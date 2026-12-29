import type { ParsedMessage } from "@/utils/types";
import type { ImapMailbox } from "@/utils/imap/mailbox";
import { toImapSearch } from "@/utils/imap/search";
import { isImapReadRefusal } from "@/utils/imap/errors";
import { createScopedLogger } from "@/utils/logger";
import {
  imapMark,
  imapSentAtMs,
  isImapKeptOut,
  mapImapMessage,
} from "@/utils/engine/mail/imap-map";
import {
  DUE,
  type MailAdapter,
  type PassTools,
} from "@/utils/engine/mail/pass-types";

const logger = createScopedLogger("engine/imap-adapter");
const PAGE = 100;
const DAY_MS = 24 * 60 * 60 * 1000;
// Folders whose mail is not kept in the index.
const LEFT_OUT = new Set(["drafts", "trash", "junk"]);

type Walk = { folder: number; cursor?: string };

// The IMAP part of the pass: the folders are walked newest first for the
// catch-up, and a search by date finds what arrived since the last pass.
export function imapAdapter(
  pass: PassTools,
  mailbox: ImapMailbox,
): MailAdapter<ParsedMessage> {
  const { state } = pass;

  async function keptFolders() {
    return (await mailbox.listFolders())
      .filter((f) => !LEFT_OUT.has(f.role ?? ""))
      .map((f) => f.path);
  }

  const adapter: MailAdapter<ParsedMessage> = {
    source: "imap_mail",
    mark: (message) => imapMark(message, { bcc: pass.bcc, bulk: pass.bulk }),
    sentAt: imapSentAtMs,
    keptOut: isImapKeptOut,
    map: (message, version) =>
      mapImapMessage({
        message,
        version,
        bcc: pass.bcc,
        bulk: pass.bulk,
      }),

    async read(rows) {
      const ids = rows.map((r) => r.messageId);
      try {
        const found = new Map(
          (await mailbox.readMessages(ids, "metadata")).map((m) => [m.id, m]),
        );
        return ids.map((id) => {
          const message = found.get(id);
          return message
            ? { id, gone: false as const, message }
            : { id, gone: true as const };
        });
      } catch (error) {
        return ids.map((id) => ({
          id,
          gone: false as const,
          failed: { network: true as const, error },
        }));
      }
    },

    // Mail that arrived since the last pass; the day is the finest the server
    // searches by, and known mail with the same mark is not sent again.
    async changes() {
      if (!state.changeCursor) return;
      await pass.keepLease();
      const since = new Date(Number(state.changeCursor) - DAY_MS);
      const startedAt = pass.clock.now().getTime();
      const changeCursor = String(startedAt);
      let refused = false;
      for (const folder of await keptFolders()) {
        let cursor: string | undefined;
        try {
          do {
            const page = await mailbox.listFolder(folder, {
              criteria: toImapSearch({ after: since }),
              limit: PAGE,
              cursor,
              format: "metadata",
            });
            if (page.messages.length > 0) {
              await pass.commit({
                due: [
                  {
                    ids: page.messages.map((m) => m.id),
                    due: DUE.changed,
                    force: true,
                  },
                ],
              });
            }
            cursor = page.nextPageToken;
          } while (cursor);
        } catch (error) {
          // One folder the server will not read must not hold up the others.
          if (!isImapReadRefusal(error)) throw error;
          refused = true;
        }
        await pass.keepLease();
      }
      if (refused) {
        logger.warn("The mail server refused to read a folder", {
          emailAccountId: pass.emailAccountId,
        });
        return;
      }
      // The cursor moves only once every page of every folder was handed over.
      await pass.commit({ reader: { changeCursor } });
      state.changeCursor = changeCursor;
    },

    async catchUpPage() {
      const folders = await keptFolders();
      const walk: Walk = state.catchupCursor
        ? (JSON.parse(state.catchupCursor) as Walk)
        : { folder: 0 };
      const folder = folders[walk.folder];
      const changeCursor =
        state.changeCursor ?? String(pass.clock.now().getTime());
      if (!folder) {
        await finish(changeCursor);
        return;
      }
      // Saved first: changes() waits for it, so a page that fails would hold
      // up the changes of every folder.
      if (!state.changeCursor) {
        await pass.commit({ reader: { changeCursor } });
        state.changeCursor = changeCursor;
      }
      const page = await mailbox.listFolder(folder, {
        criteria: toImapSearch({ after: state.after }),
        limit: PAGE,
        cursor: walk.cursor,
        format: "metadata",
      });
      const next: Walk | null = page.nextPageToken
        ? { folder: walk.folder, cursor: page.nextPageToken }
        : walk.folder + 1 < folders.length
          ? { folder: walk.folder + 1 }
          : null;
      const catchupCursor = next ? JSON.stringify(next) : null;
      const reader = { catchupCursor, catchupDone: !next, changeCursor };
      await pass.applyMessages(
        adapter,
        page.messages.map((m) => ({ id: m.id, message: m })),
        { reader },
      );
      Object.assign(state, reader);
    },
  };
  return adapter;

  async function finish(changeCursor: string) {
    const reader = { catchupCursor: null, catchupDone: true, changeCursor };
    await pass.commit({ reader });
    Object.assign(state, reader);
  }
}
