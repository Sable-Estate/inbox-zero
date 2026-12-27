import {
  type SalesforcePart,
  statusOfError,
  withinLimit,
} from "@/utils/crm/part";
import { isSalesforceConfigured } from "@/utils/crm/salesforce/api";
import { createSalesforceClient } from "@/utils/crm/salesforce/client";
import type { CrmKind, CrmRecord } from "@/utils/crm/types";

const SEARCH_KINDS: CrmKind[] = ["account", "contact", "deal", "case"];

export type SalesforceSearch =
  | { status: "ok"; records: CrmRecord[] }
  | Exclude<SalesforcePart, { status: "ok" }>;

export async function searchSalesforce(
  userId: string,
  words: string,
): Promise<SalesforceSearch> {
  if (!isSalesforceConfigured()) return { status: "not_set_up" };
  try {
    const records = await withinLimit((signal) =>
      createSalesforceClient(userId, signal).search(words, SEARCH_KINDS),
    );
    return records.length ? { status: "ok", records } : { status: "none" };
  } catch (error) {
    return statusOfError(error);
  }
}
