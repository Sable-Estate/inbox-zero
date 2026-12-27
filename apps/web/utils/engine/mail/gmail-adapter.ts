import type { gmail_v1 } from "@googleapis/gmail";
import prisma from "@/utils/prisma";
import { createScopedLogger } from "@/utils/logger";
import {
  captureGmailMailHistoryCursor,
  getGmailMailBackfillPage,
  getGmailMailChangesPage,
} from "@/utils/gmail/local-mail-sync";
import { extractErrorInfo } from "@/utils/gmail/retry";
import { createEmailProvider } from "@/utils/email/provider";
import {
  gmailMailSyncCosts,
  withLocalMailSyncBudget,
} from "@/utils/email/local-mail-sync-budget";
import {
  readGmailMessages,
  readUserLabelNames,
} from "@/utils/engine/mail/gmail-read";
import {
  deleteItems,
  gmailMark,
  isKeptOut,
  mapGmailMessage,
  sentAtMs,
} from "@/utils/engine/mail/gmail-map";
import {
  BEFORE_MARGIN_MS,
  DUE,
  type MailAdapter,
  type PassTools,
  type Priority,
} from "@/utils/engine/mail/pass-types";

const logger = createScopedLogger("engine-mail");
const PAGE = 100;

// Gmail's own part of the pass: history for changes, the message list for the
// catch-up, one read per message.
export function gmailAdapter(
  pass: PassTools,
  gmail: gmail_v1.Gmail,
): MailAdapter<gmail_v1.Schema$Message> {
  const { state, emailAccountId } = pass;
  let userLabels: Map<string, string> | null = null;
  const labelNames = async (priority: Priority) => {
    userLabels ??= await readUserLabelNames({
      gmail,
      emailAccountId,
      priority,
    });
    return userLabels;
  };
  // Label names are looked up once per read group, when one message is kept.
  let labels = new Map<string, string>();

  return {
    source: "gmail",
    mark: (message) => gmailMark(message, pass.bcc, pass.bulk),
    sentAt: sentAtMs,
    keptOut: isKeptOut,
    map: (message, version) =>
      mapGmailMessage({
        message,
        userLabels: labels,
        version,
        bcc: pass.bcc,
        bulk: pass.bulk,
      }),

    async ownAddresses() {
      try {
        const provider = await createEmailProvider({
          emailAccountId,
          provider: "google",
          logger,
          gmailClient: gmail,
        });
        return (await provider.getSendAsAddresses()).map((a) => a.email);
      } catch {
        logger.warn("Send-as addresses could not be looked up", {
          emailAccountId,
        });
        return null;
      }
    },

    async read(rows, priority) {
      // Before the reads, so a failure of this call cannot lose messages read.
      if (rows.length > 0) labels = await labelNames(priority);
      const reads = await readGmailMessages({
        gmail,
        emailAccountId,
        ids: rows.map((r) => r.messageId),
        priority,
      });
      return reads;
    },

    async changes() {
      while (state.changeCursor && !pass.clock.expired()) {
        await pass.keepLease();
        const page = await getGmailMailChangesPage({
          emailAccountId,
          gmail,
          logger,
          after: state.after,
          before: state.before,
          limit: PAGE,
          cursor: state.changeCursor,
          priority: "current",
        });
        if (page.resetRequired) return await startAgain();
        const deleted = new Set(page.confirmedDeletedMessageIds);
        const gone = await prisma.engineMailItem.findMany({
          where: {
            connectionId: pass.connectionId,
            messageId: { in: [...deleted] },
          },
        });
        const version = pass.versionNow();
        await pass.commit({
          reader: { changeCursor: page.cursor },
          due: [
            {
              ids: page.messageIds.filter((id) => !deleted.has(id)),
              due: DUE.changed,
              force: true,
            },
          ],
          removed: [...deleted],
          items: gone
            .filter((row) => row.version !== null)
            .flatMap((row) =>
              deleteItems(
                row.messageId,
                row.files,
                Math.max(version, Number(row.version) + 1),
              ),
            ),
        });
        state.changeCursor = page.cursor;
        if (!page.hasMore) return;
      }
    },

    // Sent mail already known is read once more, now with its Bcc; nothing older
    // than the window is read again.
    async sentPage() {
      await pass.keepLease();
      const { data } = await withLocalMailSyncBudget(
        {
          emailAccountId,
          provider: "google",
          priority: "backfill",
          cost: gmailMailSyncCosts.list,
        },
        (signal) =>
          gmail.users.messages.list(
            {
              userId: "me",
              labelIds: ["SENT"],
              q: `after:${Math.floor(state.after.getTime() / 1000) - 1}`,
              maxResults: PAGE,
              pageToken: state.bccCursor ?? undefined,
              fields: "nextPageToken,messages/id",
            },
            { signal, retry: false, timeout: 30_000 },
          ),
      );
      const bccCursor = data.nextPageToken ?? null;
      const reader = { bccCursor, bccDone: !bccCursor };
      await pass.commit({
        reader,
        due: [
          {
            ids: (data.messages ?? []).flatMap((m) => (m.id ? [m.id] : [])),
            due: DUE.changed,
            force: true,
          },
        ],
      });
      Object.assign(state, reader);
    },

    // Stored mail in the window is read once more; only what gets the bulk mark
    // is sent again.
    async bulkPage() {
      await pass.keepLease();
      let data: gmail_v1.Schema$ListMessagesResponse;
      try {
        ({ data } = await withLocalMailSyncBudget(
          {
            emailAccountId,
            provider: "google",
            priority: "backfill",
            cost: gmailMailSyncCosts.list,
          },
          (signal) =>
            gmail.users.messages.list(
              {
                userId: "me",
                // Sent mail is never marked, so it is not read for it.
                q: `after:${Math.floor(state.after.getTime() / 1000) - 1} -in:sent`,
                maxResults: PAGE,
                pageToken: state.bulkCursor ?? undefined,
                fields: "nextPageToken,messages/id",
              },
              { signal, retry: false, timeout: 30_000 },
            ),
        ));
      } catch (error) {
        if (!state.bulkCursor || extractErrorInfo(error).status !== 400)
          throw error;
        // The list goes again from the start; known rows are no work twice.
        await pass.commit({ reader: { bulkCursor: null } });
        state.bulkCursor = null;
        return;
      }
      const bulkCursor = data.nextPageToken ?? null;
      const reader = { bulkCursor, bulkDone: !bulkCursor };
      await pass.commit({
        reader,
        due: [
          {
            ids: (data.messages ?? []).flatMap((m) => (m.id ? [m.id] : [])),
            due: DUE.again,
            idleOnly: true,
          },
        ],
      });
      Object.assign(state, reader);
    },

    async catchUpPage() {
      let page: Awaited<ReturnType<typeof getGmailMailBackfillPage>>;
      try {
        page = await getGmailMailBackfillPage({
          emailAccountId,
          gmail,
          logger,
          after: state.after,
          before: state.before,
          limit: PAGE,
          cursor: state.catchupCursor ?? undefined,
          priority: "backfill",
        });
      } catch (error) {
        if (!state.catchupCursor || !cursorRefused(error)) throw error;
        // Known ids are skipped when the list goes again from the start.
        await pass.commit({ reader: { catchupCursor: null } });
        state.catchupCursor = null;
        return;
      }
      const catchupCursor = page.nextCursor ?? null;
      const changeCursor = state.changeCursor ?? page.historyCursor;
      await pass.commit({
        reader: { catchupCursor, catchupDone: !catchupCursor, changeCursor },
        due: [{ ids: page.messageIds, due: DUE.catchup }],
      });
      Object.assign(state, {
        catchupCursor,
        catchupDone: !catchupCursor,
        changeCursor,
      });
    },
  };

  // The change cursor is too old: list the mailbox again and check what was sent.
  async function startAgain() {
    const before = new Date(pass.clock.now().getTime() + BEFORE_MARGIN_MS);
    const changeCursor = await captureGmailMailHistoryCursor({
      emailAccountId,
      gmail,
      logger,
      after: state.after,
      before,
    });
    await pass.commit({
      reader: { before, changeCursor, catchupCursor: null, catchupDone: false },
      allSentAgain: true,
    });
    Object.assign(state, {
      before,
      changeCursor,
      catchupCursor: null,
      catchupDone: false,
    });
  }
}

function cursorRefused(error: unknown) {
  return (
    (error instanceof Error &&
      error.message === "Invalid local mail sync cursor") ||
    extractErrorInfo(error).status === 400
  );
}
