"use server";

import { unlinkSalesforce } from "@/utils/crm/salesforce/link";
import { actionClientUser } from "@/utils/actions/safe-action";

export const disconnectSalesforceAction = actionClientUser
  .metadata({ name: "disconnectSalesforce" })
  .action(async ({ ctx: { userId } }) => {
    await unlinkSalesforce(userId);
  });
