import { readContactPart, type SalesforcePart } from "@/utils/crm/part";
import { searchSalesforce } from "@/utils/crm/search";
import type { CrmRecord } from "@/utils/crm/types";

export type SalesforceFind =
  | {
      status: "ok";
      matchedBy: "email" | "domain" | "words";
      records: CrmRecord[];
      // Set when Salesforce paused part way: what was found so far.
      retryAfterSeconds?: number;
    }
  | Exclude<SalesforcePart, { status: "ok" }>;

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const DOMAIN = /^(?:[a-z0-9-]+\.)+[a-z]{2,}$/i;

// One lookup for the AI apps: an email address, a domain, or words. Always as
// the asking person, so it can never show more than their own link shows.
export async function findInSalesforce(
  userId: string,
  query: string,
): Promise<SalesforceFind> {
  const text = query.trim();
  const byAddress = EMAIL.test(text);
  if (byAddress || DOMAIN.test(text)) {
    const part = await readContactPart(userId, [
      byAddress ? text : `someone@${text}`,
    ]);
    if (part.status === "ok") {
      const [view] = part.views;
      return {
        status: "ok",
        matchedBy: view.match,
        ...(part.retryAfterSeconds
          ? { retryAfterSeconds: part.retryAfterSeconds }
          : {}),
        records: [
          view.person,
          view.account,
          ...view.deals,
          ...view.cases,
        ].filter((record): record is CrmRecord => record !== null),
      };
    }
    // A name with a dot ("Acme.Inc") is searched as words when no site fits.
    if (byAddress || part.status !== "none") return part;
  }
  const found = await searchSalesforce(userId, text);
  if (found.status !== "ok") return found;
  return { status: "ok", matchedBy: "words", records: found.records };
}
