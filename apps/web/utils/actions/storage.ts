"use server";

import { z } from "zod";
import prisma from "@/utils/prisma";
import { actionClient } from "@/utils/actions/safe-action";
import { syncStorageForEmailAccount } from "@/utils/storage-ledger/run";

export const syncStorageAction = actionClient
  .metadata({ name: "syncStorage" })
  .inputSchema(z.object({}))
  .action(async ({ ctx: { userId, logger } }) => {
    const accounts = await prisma.emailAccount.findMany({
      where: { userId },
      select: { id: true },
    });
    const outcomes = (
      await Promise.all(
        accounts.map((account) =>
          syncStorageForEmailAccount({
            emailAccountId: account.id,
            includeRaven: true,
            logger,
          }),
        ),
      )
    ).flat();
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
