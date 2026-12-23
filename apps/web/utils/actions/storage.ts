"use server";

import { z } from "zod";
import { actionClient } from "@/utils/actions/safe-action";
import { syncStorageForEmailAccount } from "@/utils/storage-ledger/run";

export const syncStorageAction = actionClient
  .metadata({ name: "syncStorage" })
  .inputSchema(z.object({}))
  .action(async ({ ctx: { emailAccountId, logger } }) => {
    const outcomes = await syncStorageForEmailAccount({
      emailAccountId,
      includeRaven: true,
      logger,
    });
    return { outcomes };
  });
