"use server";

import { after } from "next/server";
import { actionClient, actionClientUser } from "@/utils/actions/safe-action";
import {
  discoverImapBody,
  linkImapMailboxBody,
  reconnectImapMailboxBody,
} from "@/utils/actions/imap.validation";
import { clearAccountDisconnectedErrorIfResolved } from "@/utils/error-messages";
import { captureException, SafeError } from "@/utils/error";
import { runWithBackgroundLoggerFlush } from "@/utils/logger-flush";
import {
  getImapServersForUser,
  ImapAccountConflictError,
  saveImapMailbox,
  updateImapConnection,
} from "@/utils/imap/connection-store";
import { discoverMailServers } from "@/utils/imap/discovery";
import { runImapSync } from "@/utils/imap/run-sync";
import { testAndResolveMailbox } from "@/utils/imap/link-mailbox";
import { updateAccountSeats } from "@/utils/premium/seats";

export const discoverImapServersAction = actionClientUser
  .metadata({ name: "discoverImapServers" })
  .inputSchema(discoverImapBody)
  .action(async ({ parsedInput: { email } }) => {
    const discovery = await discoverMailServers(email);
    return {
      needsServerSettings: discovery.candidates.length === 0,
      note: discovery.note ?? null,
      provider: discovery.provider ?? null,
    };
  });

export const linkImapMailboxAction = actionClientUser
  .metadata({ name: "linkImapMailbox" })
  .inputSchema(linkImapMailboxBody)
  .action(
    async ({
      ctx: { userId, logger },
      parsedInput: { email, password, servers },
    }) => {
      const tested = await testAndResolveMailbox({
        email,
        password,
        servers,
        logger,
      });
      if (!tested.ok) {
        return {
          ok: false as const,
          failed: tested.failed,
          server: tested.server ?? null,
          note: tested.discovery.note ?? null,
        };
      }
      try {
        const saved = await saveImapMailbox({
          userId,
          email,
          settings: tested.settings,
        });
        await updateAccountSeats({ userId }).catch((error) => {
          logger.warn("Could not update account seats", { error });
        });
        await clearAccountDisconnectedErrorIfResolved({ userId, logger });
        return { ok: true as const, emailAccountId: saved.emailAccountId };
      } catch (error) {
        if (error instanceof ImapAccountConflictError) {
          throw new SafeError(
            "This address is already linked to another account.",
          );
        }
        throw error;
      }
    },
  );

export const reconnectImapMailboxAction = actionClientUser
  .metadata({ name: "reconnectImapMailbox" })
  .inputSchema(reconnectImapMailboxBody)
  .action(
    async ({
      ctx: { userId, logger },
      parsedInput: { emailAccountId, password, servers },
    }) => {
      // The address and servers come from what was saved; only the password is asked again.
      const current = await getImapServersForUser({ userId, emailAccountId });
      if (!current) throw new SafeError("Mailbox not found");
      const tested = await testAndResolveMailbox({
        email: current.username,
        password,
        servers: servers ?? {
          imap: {
            host: current.imapHost,
            port: current.imapPort,
            security: current.imapSecurity as "tls" | "starttls",
          },
          smtp: {
            host: current.smtpHost,
            port: current.smtpPort,
            security: current.smtpSecurity as "tls" | "starttls",
          },
        },
        logger,
      });
      if (!tested.ok) {
        return {
          ok: false as const,
          failed: tested.failed,
          server: tested.server ?? null,
        };
      }
      await updateImapConnection({
        userId,
        emailAccountId,
        settings: tested.settings,
      });
      await clearAccountDisconnectedErrorIfResolved({ userId, logger });
      return { ok: true as const, emailAccountId };
    },
  );

export const syncImapMailboxNowAction = actionClient
  .metadata({ name: "syncImapMailboxNow" })
  .action(async ({ ctx: { emailAccountId, logger } }) => {
    // The answer comes once new mail is stored; the rules run after it.
    const result = await runImapSync({
      emailAccountId,
      logger,
      deferRules: true,
    });
    if (result.status === "synced" && result.newMessageIds.length > 0) {
      after(() =>
        runWithBackgroundLoggerFlush({
          logger,
          task: async () => {
            try {
              await runImapSync({ emailAccountId, logger });
            } catch (error) {
              logger.error("Error running rules after an IMAP refresh", {
                error,
              });
              captureException(error, { emailAccountId });
            }
          },
          extra: { operation: "imap-refresh-rules" },
        }),
      );
    }
    if (result.status === "synced" && result.failedFolders.length > 0) {
      throw new SafeError(
        "Some folders could not be read. New mail in the others was read; try again later.",
      );
    }
    return { status: result.status };
  });
