import { cachedForPerson } from "@/utils/crm/cache";
import {
  SalesforceHttpError,
  salesforceGet,
  salesforceInstanceUrl,
  salesforceLinkVersion,
} from "@/utils/crm/salesforce/api";
import {
  escapeSosl,
  findAccountByDomainQuery,
  findByEmailQuery,
  findByNameQuery,
  relatedQuery,
  soslQuery,
} from "@/utils/crm/salesforce/soql";
import type {
  CrmClient,
  CrmFieldValue,
  CrmKind,
  CrmRecord,
} from "@/utils/crm/types";

type ObjectSpec = {
  object: string;
  fields: string[];
  nameField: string;
};

const OBJECTS: Record<CrmKind, ObjectSpec> = {
  account: {
    object: "Account",
    fields: ["Name", "Website", "Industry", "OwnerId"],
    nameField: "Name",
  },
  contact: {
    object: "Contact",
    fields: ["Name", "Email", "Title", "Phone", "AccountId", "OwnerId"],
    nameField: "Name",
  },
  lead: {
    object: "Lead",
    fields: ["Name", "Email", "Company", "Status", "OwnerId"],
    nameField: "Name",
  },
  deal: {
    object: "Opportunity",
    fields: [
      "Name",
      "StageName",
      "Amount",
      "CurrencyIsoCode",
      "CloseDate",
      "AccountId",
      "OwnerId",
    ],
    nameField: "Name",
  },
  case: {
    object: "Case",
    fields: ["CaseNumber", "Subject", "Status", "AccountId", "OwnerId"],
    nameField: "Subject",
  },
};

const KIND_OF_OBJECT = Object.fromEntries(
  Object.entries(OBJECTS).map(([kind, spec]) => [spec.object, kind]),
) as Record<string, CrmKind>;

type Row = Record<string, unknown> & { Id?: string; Owner?: { Name?: string } };

export function createSalesforceClient(
  userId: string,
  signal?: AbortSignal,
): CrmClient {
  // The key carries the link's version, so an answer read through one link is
  // never served after the person unlinks or links another org.
  const cached = async <T>(key: string, load: () => Promise<T>) =>
    cachedForPerson(
      userId,
      `${await salesforceLinkVersion(userId)}|${key}`,
      load,
    );

  // Single-currency orgs leave the currency off each deal; it is the org's own.
  const orgCurrency = () =>
    cached("org-currency", async () => {
      try {
        const body = (await salesforceGet({
          userId,
          signal,
          path: "/query",
          params: {
            q: "SELECT DefaultCurrencyIsoCode FROM Organization LIMIT 1",
          },
        })) as { records?: { DefaultCurrencyIsoCode?: string }[] };
        return body.records?.[0]?.DefaultCurrencyIsoCode ?? null;
      } catch (error) {
        if (isRefusal(error, "object") || isInvalidField(error)) return null;
        throw error;
      }
    });

  // The fields of an object this person may see; null when the object is
  // refused to them. Salesforce's own answer decides, never a guess.
  const visibleFields = (kind: CrmKind) =>
    cached(`describe:${kind}`, async () => {
      try {
        const body = (await salesforceGet({
          userId,
          signal,
          path: `/sobjects/${OBJECTS[kind].object}/describe`,
        })) as { fields?: { name: string }[] };
        return new Set((body.fields ?? []).map((f) => f.name));
      } catch (error) {
        if (isRefusal(error, "describe")) return null;
        throw error;
      }
    });

  // The fields to ask for: wanted and visible. Null when the object is refused.
  const selectFor = async (kind: CrmKind) => {
    const visible = await visibleFields(kind);
    if (!visible) return null;
    const fields = OBJECTS[kind].fields.filter((f) => visible.has(f));
    if (visible.has("OwnerId")) fields.push("Owner.Name");
    return ["Id", ...fields];
  };

  const toRecord = async (kind: CrmKind, row: Row): Promise<CrmRecord> => {
    const spec = OBJECTS[kind];
    const instance = await salesforceInstanceUrl(userId);
    const fields: Record<string, CrmFieldValue> = {};
    for (const [key, value] of Object.entries(row)) {
      if (key === "attributes" || key === "Owner" || key === "Id") continue;
      if (
        value === null ||
        ["string", "number", "boolean"].includes(typeof value)
      ) {
        fields[key] = value as CrmFieldValue;
      }
    }
    if (row.Owner?.Name) fields.OwnerName = row.Owner.Name;
    const id = String(row.Id);
    const name = String(row[spec.nameField] ?? row.CaseNumber ?? id);
    return {
      kind,
      id,
      name,
      url: `${instance}/lightning/r/${spec.object}/${id}/view`,
      fields,
    };
  };

  const query = async (kind: CrmKind, build: (fields: string[]) => string) => {
    const fields = await selectFor(kind);
    if (!fields) return [];
    try {
      const body = (await salesforceGet({
        userId,
        signal,
        path: "/query",
        params: { q: build(fields) },
      })) as { records?: Row[] };
      return Promise.all((body.records ?? []).map((r) => toRecord(kind, r)));
    } catch (error) {
      if (isRefusal(error, "object")) return [];
      throw error;
    }
  };

  return {
    findByEmail: (email) =>
      cached(`email:${email.toLowerCase()}`, async () => {
        const [contacts, leads] = await Promise.all([
          query("contact", (f) =>
            findByEmailQuery("Contact", email.toLowerCase(), f),
          ),
          query("lead", (f) =>
            findByEmailQuery("Lead", email.toLowerCase(), f),
          ),
        ]);
        return [...contacts, ...leads];
      }),

    findAccountsByDomain: (domain) =>
      cached(`domain:${domain.toLowerCase()}`, async () => {
        const wanted = domain.toLowerCase();
        const visible = await visibleFields("account");
        if (!visible?.has("Website")) return [];
        const found = await query("account", (f) =>
          findAccountByDomainQuery(wanted, f),
        );
        // LIKE also finds notacme.com for acme.com; only the site itself counts.
        return found.filter((record) =>
          websiteMatches(record.fields.Website, wanted),
        );
      }),

    findByName: (name, kinds) =>
      cached(`name:${kinds.join(",")}:${name}`, async () => {
        const lists = await Promise.all(
          kinds.map((kind) =>
            query(kind, (f) =>
              findByNameQuery(
                OBJECTS[kind].object,
                name,
                f,
                OBJECTS[kind].nameField,
              ),
            ),
          ),
        );
        return lists.flat();
      }),

    search: (words, kinds) =>
      cached(`sosl:${kinds.join(",")}:${words}`, async () => {
        if (!escapeSosl(words)) return [];
        const returning: Record<string, string[]> = {};
        const selects = await Promise.all(kinds.map((kind) => selectFor(kind)));
        kinds.forEach((kind, index) => {
          const fields = selects[index];
          if (fields) returning[OBJECTS[kind].object] = fields;
        });
        if (!Object.keys(returning).length) return [];
        try {
          const body = (await salesforceGet({
            userId,
            signal,
            path: "/search",
            params: { q: soslQuery(words, returning) },
          })) as {
            searchRecords?: (Row & { attributes?: { type?: string } })[];
          };
          const records: CrmRecord[] = [];
          for (const row of body.searchRecords ?? []) {
            const kind = KIND_OF_OBJECT[row.attributes?.type ?? ""];
            if (kind) records.push(await toRecord(kind, row));
          }
          return records;
        } catch (error) {
          if (isRefusal(error, "object")) return [];
          throw error;
        }
      }),

    read: (kind, id) =>
      cached(`read:${kind}:${id}`, async () => {
        const fields = await selectFor(kind);
        if (!fields) return null;
        try {
          const row = (await salesforceGet({
            userId,
            signal,
            path: `/sobjects/${OBJECTS[kind].object}/${encodeURIComponent(id)}`,
            params: { fields: fields.join(",") },
          })) as Row;
          return toRecord(kind, { ...row, Id: id });
        } catch (error) {
          if (isRefusal(error, "record")) return null;
          throw error;
        }
      }),

    listOpenDeals: (accountId) =>
      cached(`deals:${accountId}`, async () => {
        const deals = await query("deal", (f) =>
          relatedQuery("Opportunity", accountId, f, "CloseDate"),
        );
        if (
          !deals.some(
            (d) =>
              typeof d.fields.Amount === "number" && !d.fields.CurrencyIsoCode,
          )
        ) {
          return deals;
        }
        const currency = await orgCurrency();
        if (!currency) return deals;
        return deals.map((d) =>
          typeof d.fields.Amount === "number" && !d.fields.CurrencyIsoCode
            ? { ...d, fields: { ...d.fields, CurrencyIsoCode: currency } }
            : d,
        );
      }),

    listOpenCases: (accountId) =>
      cached(`cases:${accountId}`, () =>
        query("case", (f) => relatedQuery("Case", accountId, f, "CaseNumber")),
      ),
  };
}

// Salesforce's documented error codes for a person who may not see something.
// Anything else (API access switched off, address or hours restrictions, a
// malformed query) is a failure and must be shown as one, never as "nothing
// found". A missing record is only "not there" when one record was asked for.
const NO_RIGHT_CODES = new Set([
  "INSUFFICIENT_ACCESS",
  "INSUFFICIENT_ACCESS_OR_READONLY",
  "INSUFFICIENT_ACCESS_ON_CROSS_REFERENCE_ENTITY",
]);

// Describing an object the person cannot see answers 404 NOT_FOUND, as does
// asking for one record that is not there or not theirs.
function isRefusal(error: unknown, scope: "object" | "describe" | "record") {
  if (!(error instanceof SalesforceHttpError)) return false;
  if (error.code === "INVALID_TYPE") return true;
  if (error.code && NO_RIGHT_CODES.has(error.code)) return true;
  return scope !== "object" && error.code === "NOT_FOUND";
}

// Orgs with one currency have no currency field on the organization.
function isInvalidField(error: unknown) {
  return error instanceof SalesforceHttpError && error.code === "INVALID_FIELD";
}

function websiteMatches(website: unknown, domain: string) {
  if (typeof website !== "string") return false;
  try {
    const host = new URL(
      /^[a-z]+:\/\//i.test(website) ? website : `https://${website}`,
    ).hostname.toLowerCase();
    return host === domain || host.endsWith(`.${domain}`);
  } catch {
    return false;
  }
}
