import { createHash } from "node:crypto";
import type { EmailProvider } from "@/utils/email/types";
import type { Logger } from "@/utils/logger";
import prisma from "@/utils/prisma";
import {
  type ClientSource,
  createClientSource,
} from "@/utils/imap/client-source";
import { cleanupInvalidTokens } from "@/utils/auth/cleanup-invalid-tokens";
import type { ImapAccountSettings } from "@/utils/imap/connection";
import { ImapConnectionError } from "@/utils/imap/errors";
import { loadImapAccount } from "@/utils/imap/connection-store";
import { ImapMailbox } from "@/utils/imap/mailbox";
import type { ImapNetwork } from "@/utils/imap/network";
import { createPrismaStore } from "@/utils/imap/prisma-store";
import { ImapProvider } from "@/utils/imap/provider";

const sources = new Map<string, { signature: string; source: ClientSource }>();

/**
 * One connection source per mailbox is shared by every provider made for it,
 * so the limit of connections per mailbox holds across requests. A changed
 * password or server replaces the source.
 */
export async function createImapProvider(args: {
  emailAccountId: string;
  logger: Logger;
  network?: ImapNetwork;
}): Promise<EmailProvider> {
  const { mailbox, store, settings, ownerEmail, timeZone } =
    await createImapParts(args);
  return new ImapProvider({
    mailbox,
    store,
    settings,
    network: args.network,
    logger: args.logger,
    ownerEmail,
    timeZone,
  });
}

/** The pieces a provider is made of; the sync job reads through the same shared source. */
export async function createImapParts({
  emailAccountId,
  logger,
  network,
}: {
  emailAccountId: string;
  logger: Logger;
  network?: ImapNetwork;
}) {
  const account = await loadImapAccount(emailAccountId);
  if (!account) throw new Error("This mailbox has no IMAP connection");
  if (account.disconnected) {
    throw new ImapConnectionError("password_refused", "imap");
  }
  const { settings } = account;
  const signature = settingsSignature(settings);
  let entry = sources.get(emailAccountId);
  if (!entry || entry.signature !== signature) {
    await entry?.source.close().catch(() => {});
    entry = {
      signature,
      source: createClientSource({
        emailAccountId,
        settings,
        network,
        logger,
        isDisconnected: async () =>
          (await loadImapAccount(emailAccountId))?.disconnected ?? false,
        onRefused: async () => {
          const current = await loadImapAccount(emailAccountId);
          if (!current || settingsSignature(current.settings) !== signature) {
            return;
          }
          await cleanupInvalidTokens({
            emailAccountId,
            reason: "invalid_grant",
            failedAccessToken: null,
            logger,
          });
        },
        onThrottled: (until) => {
          prisma.imapConnection
            .update({
              where: { emailAccountId },
              data: { syncBackoffUntil: until },
            })
            .catch(() => {});
        },
      }),
    };
    sources.set(emailAccountId, entry);
  }

  const store = createPrismaStore(emailAccountId);
  return {
    source: entry.source,
    mailbox: new ImapMailbox({ source: entry.source, store, logger }),
    store,
    settings,
    ownerEmail: account.ownerEmail,
    timeZone: account.timeZone,
  };
}

export async function closeImapSource(emailAccountId: string) {
  const entry = sources.get(emailAccountId);
  sources.delete(emailAccountId);
  await entry?.source.close();
}

function settingsSignature(settings: ImapAccountSettings) {
  return createHash("sha256")
    .update(
      JSON.stringify([
        settings.username,
        settings.password,
        settings.imap,
        settings.smtp,
      ]),
    )
    .digest("hex");
}
