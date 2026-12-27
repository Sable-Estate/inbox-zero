import { z } from "zod";
import { MAX_CRM_QUERY_LENGTH } from "@/utils/crm/types";
import { findInSalesforce } from "@/utils/crm/find";

export const findInSalesforceInputShape = {
  query: z
    .string()
    .trim()
    .min(1)
    .max(MAX_CRM_QUERY_LENGTH)
    .describe(
      "An email address (the matching contact or lead, its account, open deals and open cases), a company domain (the matching account), or a name or words (accounts, contacts, deals and cases).",
    ),
};

export function findInSalesforceForMcp({
  userId,
  query,
}: {
  userId: string;
  query: string;
}) {
  return findInSalesforce(userId, query);
}
