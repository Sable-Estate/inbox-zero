import { z } from "zod";
import prisma from "@/utils/prisma";
import { createMcpEmailProvider } from "@/utils/mcp/mailbox-budget";
import type { Logger } from "@/utils/logger";
import { resolveMcpEmailAccount } from "@/utils/mcp/account-selection";
import { mcpAccountSelectorShape } from "@/utils/mcp/email-tools";
import { sourceWithSpace } from "@/utils/storage-ledger/space-label";
import {
  dedupeStorageFiles,
  searchStorageFiles,
  storageSearchSchema,
} from "@/utils/storage-ledger/search";

export const searchStorageFilesInputShape = {
  ...mcpAccountSelectorShape,
  query: z
    .string()
    .trim()
    .max(200)
    .optional()
    .describe("Part of the file name."),
  type: storageSearchSchema.shape.type.describe("Kind of file."),
  source: storageSearchSchema.shape.source.describe(
    "raven_drive (Raven Drive), google (Google Drive), microsoft (OneDrive), dropbox (Dropbox) or box (Box).",
  ),
  modifiedFrom: z
    .string()
    .max(40)
    .optional()
    .describe("Only files modified on or after this date (ISO 8601)."),
  modifiedTo: z
    .string()
    .max(40)
    .optional()
    .describe("Only files modified on or before this date (ISO 8601)."),
  senderEmail: z
    .string()
    .trim()
    .max(320)
    .optional()
    .describe("Only files saved from an email sent by this address."),
  limit: z.number().int().min(1).max(100).optional(),
  cursor: z
    .string()
    .max(128)
    .optional()
    .describe("nextCursor from the previous page."),
};

/** Reads the signed-in user's own file ledger; never another user's rows. */
export async function searchStorageFilesForMcp({
  userId,
  emailAccountId,
  emailAddress,
  logger,
  ...rest
}: {
  userId: string;
  emailAccountId?: string;
  emailAddress?: string;
  logger: Logger;
} & Record<string, unknown>) {
  const filters = storageSearchSchema.parse(rest);
  const account =
    emailAccountId || emailAddress
      ? await resolveMcpEmailAccount({ userId, emailAccountId, emailAddress })
      : undefined;

  const result = await searchStorageFiles({
    userId,
    emailAccountId: account?.id,
    filters,
  });
  const files = dedupeStorageFiles(result.files);
  const subjects = await findSourceSubjects(files, logger);

  return {
    files: files.map((file) => ({
      name: file.name,
      source: sourceWithSpace(file),
      folder: file.folder,
      modified: file.modifiedAt?.toISOString() ?? null,
      sizeBytes: file.sizeBytes,
      link: file.link,
      sourceEmailSubject:
        (file.sourceMessageId &&
          subjects.get(`${file.emailAccountId}:${file.sourceMessageId}`)) ||
        null,
    })),
    nextCursor: result.nextCursor,
  };
}

async function findSourceSubjects(
  files: { emailAccountId: string; sourceMessageId: string | null }[],
  logger: Logger,
) {
  const byAccount = new Map<string, Set<string>>();
  for (const file of files) {
    if (!file.sourceMessageId) continue;
    const set = byAccount.get(file.emailAccountId) ?? new Set<string>();
    set.add(file.sourceMessageId);
    byAccount.set(file.emailAccountId, set);
  }

  const subjects = new Map<string, string>();
  for (const [emailAccountId, messageIds] of byAccount) {
    try {
      const account = await prisma.emailAccount.findUnique({
        where: { id: emailAccountId },
        select: { account: { select: { provider: true } } },
      });
      if (!account) continue;
      const provider = await createMcpEmailProvider({
        emailAccountId,
        provider: account.account.provider,
        logger,
      });
      const messages = await provider.getMessagesBatch([...messageIds]);
      for (const message of messages)
        subjects.set(
          `${emailAccountId}:${message.id}`,
          message.headers.subject,
        );
    } catch (error) {
      // The subject is a nicety; the file rows are still returned.
      logger.warn("Could not read source email subjects", { error });
    }
  }
  return subjects;
}
