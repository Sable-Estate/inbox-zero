import { isSalesforceConfigured } from "@/utils/crm/salesforce/api";
import { createSalesforceClient } from "@/utils/crm/salesforce/client";
import {
  type CrmClient,
  CrmBusyError,
  CrmNotLinkedError,
  CrmReconnectError,
  CrmSlowError,
  type CrmRecord,
} from "@/utils/crm/types";
import { createScopedLogger } from "@/utils/logger";

const logger = createScopedLogger("crm-part");

const MAX_ACCOUNTS = 5;
const MAX_ADDRESSES = 8;
const PART_LIMIT_MS = 6000;

// Domains shared by many unrelated people; they never name a company.
const PUBLIC_MAIL_DOMAINS = new Set([
  "gmail.com",
  "googlemail.com",
  "outlook.com",
  "hotmail.com",
  "live.com",
  "yahoo.com",
  "icloud.com",
  "me.com",
  "aol.com",
  "proton.me",
  "protonmail.com",
  "gmx.com",
  "mail.com",
]);

export type CrmView = {
  match: "email" | "domain";
  person: CrmRecord | null;
  account: CrmRecord | null;
  deals: CrmRecord[];
  cases: CrmRecord[];
  ownerName: string | null;
};

export type SalesforcePart =
  | { status: "ok"; views: CrmView[] }
  | { status: "none" }
  | { status: "not_set_up" }
  | { status: "not_linked" }
  | { status: "reconnect" }
  | { status: "busy"; retryAfterSeconds: number }
  | { status: "slow" }
  | { status: "error" };

export function readContactPart(userId: string, addresses: string[]) {
  return readPart(userId, async (client) => {
    for (const address of addresses.slice(0, MAX_ADDRESSES)) {
      const view = await viewForAddress(client, address);
      if (view) return [view];
    }
    return [];
  });
}

export function readProjectPart(userId: string, addresses: string[]) {
  return readPart(userId, async (client) => {
    const views: CrmView[] = [];
    const seen = new Set<string>();
    for (const address of addresses.slice(0, MAX_ADDRESSES)) {
      if (views.length >= MAX_ACCOUNTS) break;
      const view = await viewForAddress(client, address);
      const key = view?.account?.id ?? view?.person?.id;
      if (!view || !key || seen.has(key)) continue;
      seen.add(key);
      views.push(view);
    }
    return views;
  });
}

async function readPart(
  userId: string,
  run: (client: CrmClient) => Promise<CrmView[]>,
): Promise<SalesforcePart> {
  if (!isSalesforceConfigured()) return { status: "not_set_up" };
  const timer = withLimit();
  try {
    const views = await Promise.race([
      run(createSalesforceClient(userId)),
      timer.expired,
    ]);
    return views.length ? { status: "ok", views } : { status: "none" };
  } catch (error) {
    return statusOfError(error);
  } finally {
    timer.stop();
  }
}

export function statusOfError(
  error: unknown,
): Exclude<SalesforcePart, { status: "ok" | "none" | "not_set_up" }> {
  if (error instanceof CrmNotLinkedError) return { status: "not_linked" };
  if (error instanceof CrmReconnectError) return { status: "reconnect" };
  if (error instanceof CrmBusyError) {
    return { status: "busy", retryAfterSeconds: error.retryAfterSeconds };
  }
  if (error instanceof CrmSlowError) return { status: "slow" };
  logger.warn("Salesforce part failed", {
    errorName: error instanceof Error ? error.name : "UnknownError",
  });
  return { status: "error" };
}

function withLimit() {
  let handle: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    handle = setTimeout(() => reject(new CrmSlowError()), PART_LIMIT_MS);
  });
  return { expired, stop: () => clearTimeout(handle) };
}

async function viewForAddress(
  client: CrmClient,
  address: string,
): Promise<CrmView | null> {
  const email = address.trim().toLowerCase();
  const found = await client.findByEmail(email);
  const person =
    found.find((r) => r.kind === "contact") ??
    found.find((r) => r.kind === "lead") ??
    null;

  if (person) {
    const accountId =
      typeof person.fields.AccountId === "string"
        ? person.fields.AccountId
        : null;
    const account = accountId ? await client.read("account", accountId) : null;
    return withRelated(client, "email", person, account);
  }

  const domain = email.split("@")[1];
  if (!domain || PUBLIC_MAIL_DOMAINS.has(domain)) return null;
  const [account] = await client.findAccountsByDomain(domain);
  return account ? withRelated(client, "domain", null, account) : null;
}

async function withRelated(
  client: CrmClient,
  match: CrmView["match"],
  person: CrmRecord | null,
  account: CrmRecord | null,
): Promise<CrmView> {
  const [deals, cases] = account
    ? await Promise.all([
        client.listOpenDeals(account.id),
        client.listOpenCases(account.id),
      ])
    : [[], []];
  const owner = person?.fields.OwnerName ?? account?.fields.OwnerName;
  return {
    match,
    person,
    account,
    deals,
    cases,
    ownerName: typeof owner === "string" ? owner : null,
  };
}
