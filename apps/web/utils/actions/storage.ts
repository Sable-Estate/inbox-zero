"use server";

import { z } from "zod";
import prisma from "@/utils/prisma";
import { createRunClock } from "@/utils/engine/run-clock";
import { actionClient } from "@/utils/actions/safe-action";
import { syncStorageForEmailAccount } from "@/utils/storage-ledger/run";

// What is left is read by the next refresh or the cron.
const REFRESH_BUDGET_MS = 40 * 1000;

export const syncStorageAction = actionClient
  .metadata({ name: "syncStorage" })
  .inputSchema(z.object({}))
  .action(async ({ ctx: { emailAccountId, logger } }) => {
    const outcomes = await syncStorageForEmailAccount({
      emailAccountId,
      includeRaven: true,
      logger,
      clock: createRunClock(new Date(), undefined, REFRESH_BUDGET_MS),
    });
    return { outcomes };
  });

export const disconnectStorageAction = actionClient
  .metadata({ name: "disconnectStorage" })
  .inputSchema(z.object({ provider: z.enum(["dropbox", "box"]) }))
  .action(async ({ ctx: { emailAccountId }, parsedInput: { provider } }) => {
    // Deleting the row also removes its ledger rows and tokens (cascade).
    await prisma.storageConnection.deleteMany({
      where: { emailAccountId, provider },
    });
  });
