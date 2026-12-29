import prisma from "@/utils/prisma";
import { createScopedLogger } from "@/utils/logger";
import type { OutlookClient } from "@/utils/outlook/client-types";
import {
  CHECK_PAGE,
  CHECK_SELECT,
  CHECK_MARGIN_MS,
  graphGet,
  graphStatus,
  isAllowedMessagesLink,
  isItemNotFound,
  isOwnFault,
  LIST_EXPAND,
  isAllowedSentLink,
  listSelect,
  PAGE,
  type GraphContext,
  type GraphMessage,
  type GraphPage,
} from "@/utils/engine/mail/outlook-graph";
import {
  folderTree,
  type FolderInfo,
} from "@/utils/engine/mail/outlook-folders";
import {
  lacksHeaders,
  mapOutlookMessage,
  outlookMark,
  outlookSentAt,
  withoutBulkMark,
} from "@/utils/engine/mail/outlook-map";
import {
  BEFORE_MARGIN_MS,
  DUE,
  GIVE_UP_TRIES,
  HOUR_MS,
  isNetworkError,
  MAX_NETWORK_STREAK,
  MessageError,
  MINUTE_MS,
  type MailAdapter,
  type MailRead,
  type PassTools,
  type Priority,
} from "@/utils/engine/mail/pass-types";

const logger = createScopedLogger("engine-mail-outlook");
// One line per mailbox until a page comes with headers again.
const headerlessLogged = new Set<string>();
// How many rounds in a row a whole page came without headers, per mailbox.
const headerlessTries = new Map<string, number>();
const HEADERLESS_TRIES = 5;

const CHANGES_OVERLAP_MS = 2 * MINUTE_MS;
const CHECK_EVERY_MS = 6 * HOUR_MS;
const ATTEMPTS = 3;

type Position = { t: number; skip: number };
// The check's cursor keeps when the check began: its list starts a small margin
// after that, and only mail read before it can be missed by it.
type CheckCursor = Position & { startedAt: number };
type ChangeCursor = Position & { newest: number; done: boolean };
type Order = {
  prop: "receivedDateTime" | "lastModifiedDateTime";
  direction: "asc" | "desc";
  // The lower bound of a descending list.
  lowest?: number;
  size: number;
  select: string;
  expand?: string;
  priority: Priority;
};

// Outlook's part of the pass: three lists over /me/messages, each paged by a
// time; one read alone per message; the folder tree decides what is kept out.
export function outlookAdapter(
  pass: PassTools,
  client: OutlookClient,
): MailAdapter<GraphMessage> {
  const { state, emailAccountId } = pass;
  const tree = folderTree({ client, emailAccountId, clock: pass.clock });
  const folderOf = new WeakMap<GraphMessage, FolderInfo>();
  let priority: Priority = "current";
  const walks = {
    catchup: {} as { link?: string },
    changes: {} as { link?: string },
    check: {} as { link?: string },
    bulk: {} as { link?: string },
  };
  const graph = (p: Priority): GraphContext => ({
    client,
    emailAccountId,
    priority: p,
  });
  // While the bulk mark is taken along, mail without headers on a page that
  // has some is left out and read alone, where its own answer decides. Mail
  // with a stored row keeps its stored mark, so it stays and is not read again.
  const leaveOutHeaderless = async (items: GraphMessage[]) => {
    const headerless = items.filter(lacksHeaders);
    const mixed =
      pass.bulk &&
      headerless.length > 0 &&
      headerless.length < items.filter((m) => !m.isDraft).length;
    if (!mixed) return { kept: items, due: [] };
    const stored = new Set(
      (
        await prisma.engineMailItem.findMany({
          where: {
            connectionId: pass.connectionId,
            messageId: { in: headerless.map((m) => m.id as string) },
            // A row made only to read the mail alone later holds no answer yet.
            version: { not: null },
          },
          select: { messageId: true },
        })
      ).map((row) => row.messageId),
    );
    const leftOut = headerless.filter((m) => !stored.has(m.id as string));
    if (leftOut.length === 0) return { kept: items, due: [] };
    return {
      kept: items.filter((m) => !leftOut.includes(m)),
      due: [
        {
          ids: leftOut.map((m) => m.id as string),
          due: DUE.again,
          force: true,
        },
      ],
    };
  };
  const adapter: MailAdapter<GraphMessage> = {
    source: "microsoft_mail",
    waitsForOutbox: true,
    mark: (message, stored) =>
      outlookMark(message, {
        bcc: pass.bcc,
        bulk: pass.bulk,
        sent: folderOf.get(message)?.folder === "sent",
        stored,
      }),
    sentAt: outlookSentAt,
    async keptOut(message) {
      if (message.isDraft) return true;
      const info = await tree.classify(message.parentFolderId, priority);
      folderOf.set(message, info);
      return info.keptOut;
    },
    map: (message, version, stored) =>
      mapOutlookMessage({
        message,
        folder: folderOf.get(message) as FolderInfo,
        version,
        bcc: pass.bcc,
        bulk: pass.bulk,
        stored,
      }),

    async read(rows, p) {
      priority = p;
      const reads: MailRead<GraphMessage>[] = [];
      let streak = 0;
      for (const row of rows) {
        if (streak >= MAX_NETWORK_STREAK) break;
        const id = row.messageId;
        try {
          const message = await graphGet<GraphMessage>(graph(p), {
            path: `/me/messages/${encodeURIComponent(id)}`,
            select: listSelect(pass),
            expand: LIST_EXPAND,
          });
          if (message.id !== id)
            reads.push({
              id,
              gone: false,
              failed: { error: new Error("Outlook returned another message") },
            });
          else reads.push({ id, gone: false, message });
          streak = 0;
        } catch (error) {
          const status = graphStatus(error);
          if (isItemNotFound(error)) reads.push({ id, gone: true });
          // Only this message is at fault; the others are still read.
          else if (isOwnFault(error))
            reads.push({ id, gone: false, failed: { status, error } });
          else if (isNetworkError(error, status)) {
            streak++;
            reads.push({
              id,
              gone: false,
              failed: { network: true, error },
            });
          } else throw error;
        }
      }
      return reads;
    },

    async changes() {
      let cursor = parseChange(state.changeCursor);
      if (!cursor) {
        const start = state.before.getTime() - BEFORE_MARGIN_MS;
        cursor = {
          t: start - CHANGES_OVERLAP_MS,
          skip: 0,
          newest: start,
          done: false,
        };
        await pass.commit({ reader: { changeCursor: JSON.stringify(cursor) } });
        state.changeCursor = JSON.stringify(cursor);
      } else if (cursor.done) {
        cursor = {
          t: cursor.newest - CHANGES_OVERLAP_MS,
          skip: 0,
          newest: cursor.newest,
          done: false,
        };
      }
      while (!pass.clock.expired()) {
        await pass.keepLease();
        priority = "current";
        const page = await listPage(graph("current"), walks.changes, cursor, {
          prop: "lastModifiedDateTime",
          direction: "asc",
          size: PAGE,
          select: listSelect(pass),
          expand: LIST_EXPAND,
          priority: "current",
        });
        const newest = Math.max(
          cursor.newest,
          ...page.items.map((m) => validTime(m, "lastModifiedDateTime") ?? 0),
        );
        const next: ChangeCursor = page.end
          ? { t: newest, skip: 0, newest, done: true }
          : { ...page.next, newest, done: false };
        const save = { reader: { changeCursor: JSON.stringify(next) } };
        if (page.idsOnly) {
          await pass.commit({
            ...save,
            due: [
              {
                ids: page.items.map((m) => m.id as string),
                due: DUE.changed,
                force: true,
              },
            ],
          });
        } else {
          const { kept, due } = await leaveOutHeaderless(page.items);
          await pass.applyMessages(
            adapter,
            kept.map((m) => ({
              id: m.id as string,
              message: m,
              modifiedAt: validTime(m, "lastModifiedDateTime") ?? undefined,
            })),
            { ...save, due },
          );
        }
        state.changeCursor = save.reader.changeCursor;
        cursor = next;
        if (page.end) return;
      }
    },

    async catchUpPage() {
      priority = "backfill";
      const position = state.catchupCursor
        ? (JSON.parse(state.catchupCursor) as Position)
        : { t: state.before.getTime() - 1000, skip: 0 };
      const page = await listPage(graph("backfill"), walks.catchup, position, {
        prop: "receivedDateTime",
        direction: "desc",
        lowest: state.after.getTime(),
        size: PAGE,
        select: listSelect(pass),
        expand: LIST_EXPAND,
        priority: "backfill",
      });
      const catchupCursor = page.end ? null : JSON.stringify(page.next);
      const reader = {
        catchupCursor,
        catchupDone: page.end,
        ...(page.end
          ? {
              checkNextAt: new Date(
                pass.clock.now().getTime() + CHECK_EVERY_MS,
              ),
            }
          : {}),
      };
      if (page.idsOnly) {
        await pass.commit({
          reader,
          due: [
            { ids: page.items.map((m) => m.id as string), due: DUE.catchup },
          ],
        });
      } else {
        const { kept, due } = await leaveOutHeaderless(page.items);
        await pass.applyMessages(
          adapter,
          kept.map((m) => ({ id: m.id as string, message: m })),
          { reader, due },
        );
      }
      Object.assign(state, { catchupCursor, catchupDone: page.end });
      if (page.end) state.checkNextAt = reader.checkNextAt ?? null;
    },

    // Sent mail already known is read once more, now with its Bcc; nothing older
    // than the window is read again.
    async sentPage() {
      priority = "backfill";
      await pass.keepLease();
      const link = state.bccCursor;
      if (link && !isAllowedSentLink(link)) {
        await pass.commit({ reader: { bccCursor: null } });
        state.bccCursor = null;
        return;
      }
      const page = await graphGet<{
        value?: { id?: string }[];
        "@odata.nextLink"?: string;
      }>(
        graph("backfill"),
        link
          ? { link, top: PAGE }
          : {
              path: "/me/mailFolders/sentitems/messages",
              select: "id",
              filter: `receivedDateTime ge ${state.after.toISOString()}`,
              top: PAGE,
            },
      );
      const next = page["@odata.nextLink"];
      const bccCursor = next && isAllowedSentLink(next) ? next : null;
      const reader = { bccCursor, bccDone: !bccCursor };
      await pass.commit({
        reader,
        due: [
          {
            ids: (page.value ?? []).flatMap((m) => (m.id ? [m.id] : [])),
            due: DUE.changed,
            force: true,
          },
        ],
      });
      Object.assign(state, reader);
    },

    // The mailbox is listed again, with the headers, like the catch-up; a
    // message is sent again only when its mark changes.
    async bulkPage() {
      priority = "backfill";
      // From the present: mail that came after the first reading is stored too.
      const position = state.bulkCursor
        ? (JSON.parse(state.bulkCursor) as Position)
        : { t: pass.clock.now().getTime() + CHECK_MARGIN_MS, skip: 0 };
      const page = await listPage(graph("backfill"), walks.bulk, position, {
        prop: "receivedDateTime",
        direction: "desc",
        lowest: state.after.getTime(),
        size: PAGE,
        select: listSelect(pass),
        expand: LIST_EXPAND,
        priority: "backfill",
      });
      const headerless = page.idsOnly ? [] : page.items.filter(lacksHeaders);
      // Drafts come without headers; they say nothing about the page.
      const wholePage =
        headerless.length > 0 &&
        headerless.length === page.items.filter((m) => !m.isDraft).length;
      if (wholePage) {
        // Graph sent no headers: the page is not marked as seen, the next
        // round reads it again, a few times; then it is left out like the
        // mail without headers on a page that has some.
        const tries = (headerlessTries.get(pass.connectionId) ?? 0) + 1;
        if (tries < HEADERLESS_TRIES) {
          headerlessTries.set(pass.connectionId, tries);
          if (!headerlessLogged.has(pass.connectionId)) {
            headerlessLogged.add(pass.connectionId);
            logger.warn(
              "A page of mail came without headers; tried again later",
            );
          }
          return false;
        }
      }
      headerlessTries.delete(pass.connectionId);
      headerlessLogged.delete(pass.connectionId);
      const bulkCursor = page.end ? null : JSON.stringify(page.next);
      const reader = { bulkCursor, bulkDone: page.end };
      if (page.idsOnly) {
        await pass.commit({
          reader,
          due: [
            {
              ids: page.items.map((m) => m.id as string),
              due: DUE.again,
              idleOnly: true,
            },
          ],
        });
      } else {
        // Mail without headers on a page that has some is left out; it is read
        // alone once, where its own answer decides, and not listed again.
        const left = new Set(headerless);
        const ids = headerless.map((m) => m.id as string);
        await pass.applyMessages(
          adapter,
          page.items
            .filter((m) => !left.has(m))
            .map((m) => ({ id: m.id as string, message: m })),
          {
            reader,
            due: [
              { ids, due: DUE.again },
              { ids, due: DUE.again, idleOnly: true },
            ],
          },
        );
      }
      Object.assign(state, reader);
    },

    // The check for permanent deletions, one page at a time.
    async more() {
      const now = pass.clock.now();
      const running = state.checkCursor !== null;
      if (!running && (!state.checkNextAt || now < state.checkNextAt))
        return false;
      priority = "backfill";
      const number = running ? state.checkNumber : state.checkNumber + 1;
      const position: CheckCursor = state.checkCursor
        ? (JSON.parse(state.checkCursor) as CheckCursor)
        : {
            t: now.getTime() + CHECK_MARGIN_MS,
            skip: 0,
            startedAt: now.getTime(),
          };
      await pass.keepLease();
      const page = await listPage(graph("backfill"), walks.check, position, {
        prop: "receivedDateTime",
        direction: "desc",
        lowest: state.after.getTime(),
        size: CHECK_PAGE,
        select: CHECK_SELECT,
        priority: "backfill",
      });
      const ids = page.items.map((m) => m.id as string);
      const known = new Map(
        (
          await prisma.engineMailItem.findMany({
            where: { connectionId: pass.connectionId, messageId: { in: ids } },
          })
        ).map((r) => [r.messageId, r]),
      );
      const create: string[] = [];
      const promote: string[] = [];
      const seen: string[] = [];
      for (const item of page.items) {
        const id = item.id as string;
        const row = known.get(id);
        const folder = await classifyFolder(item.parentFolderId);
        const keptOut = folder ? folder.keptOut : null;
        if (!row) {
          if (keptOut !== true) create.push(id);
        } else if (row.version === null) {
          // Waiting to be read for the first time.
        } else if (row.tries >= GIVE_UP_TRIES && row.due === DUE.none) {
          // Given up; a change of the message starts it afresh.
        } else if (row.due !== DUE.none) {
          seen.push(id);
        } else if (
          page.idsOnly ||
          keptOut !== false ||
          // The check lists without headers, so it cannot see the bulk mark.
          withoutBulkMark(row.mark) !==
            outlookMark(item, {
              bcc: pass.bcc,
              sent: folder?.folder === "sent",
            })
        ) {
          promote.push(id);
        } else {
          seen.push(id);
        }
      }
      const reader = page.end
        ? {
            checkNumber: number,
            checkCursor: null,
            checkNextAt: new Date(now.getTime() + CHECK_EVERY_MS),
          }
        : {
            checkNumber: number,
            checkCursor: JSON.stringify({
              ...page.next,
              startedAt: position.startedAt,
            } satisfies CheckCursor),
          };
      await pass.commit({
        reader,
        due: [
          { ids: create, due: DUE.again },
          { ids: promote, due: DUE.again, force: true },
        ],
        seen: { ids: seen, number },
        checkEnded: page.end
          ? { number, startedAt: position.startedAt }
          : undefined,
      });
      Object.assign(state, reader);
      return true;
    },
  };
  return adapter;

  // Unknown (null) when the folder is not found even after a reread.
  async function classifyFolder(folderId: string | null | undefined) {
    try {
      return await tree.classify(folderId, "backfill");
    } catch (error) {
      if (!(error instanceof MessageError)) throw error;
      return null;
    }
  }
}

type ListedPage = {
  items: GraphMessage[];
  idsOnly: boolean;
  end: boolean;
  next: Position;
};

// One page of a list ordered by a time. The time is the cursor: the next page
// asks again from the last second seen and the marks skip what is known. When
// a whole page is one second, Graph's own link goes on (or, if that is refused,
// a count of what was seen in that second).
async function listPage(
  ctx: GraphContext,
  walk: { link?: string },
  position: Position,
  order: Order,
): Promise<ListedPage> {
  const filter =
    order.direction === "asc"
      ? `${order.prop} ge ${isoSeconds(position.t)}`
      : `${order.prop} lt ${isoSeconds(position.t + 1000)}${
          order.lowest === undefined
            ? ""
            : ` and ${order.prop} ge ${isoSeconds(order.lowest)}`
        }`;
  const request = {
    path: "/me/messages",
    filter,
    orderby: `${order.prop} ${order.direction}`,
    top: order.size,
    skip: position.skip || undefined,
  };
  let page: GraphPage | null = null;
  let idsOnly = false;
  let lastError: unknown;
  for (let attempt = 0; attempt < ATTEMPTS && !page; ) {
    const link = walk.link;
    try {
      page = link
        ? await graphGet<GraphPage>(ctx, { link, top: order.size })
        : await graphGet<GraphPage>(ctx, {
            ...request,
            select: order.select,
            expand: order.expand,
          });
    } catch (error) {
      if (!isOwnFault(error)) throw error;
      // A refused link goes again from the time.
      if (link) walk.link = undefined;
      else attempt++;
      lastError = error;
    }
  }
  if (!page) {
    // The page cannot be read whole: ask for ids and times only.
    idsOnly = true;
    try {
      page = await graphGet<GraphPage>(ctx, {
        ...request,
        select: `id,${order.prop}`,
      });
    } catch (error) {
      throw isOwnFault(error) ? lastError : error;
    }
  }
  const items = page.value.filter((m) => typeof m.id === "string");
  // An item without a valid time still goes on (its own row fails); only the
  // ones with a time can move the cursor.
  const timed = items.filter((m) => validTime(m, order.prop) !== null);
  const first = timed[0];
  const last = timed.at(-1);
  const link = page["@odata.nextLink"];
  const end = items.length === 0 || (!link && items.length < order.size);
  if (end) {
    walk.link = undefined;
    return { items, idsOnly, end: true, next: position };
  }
  if (!first || !last) {
    walk.link = undefined;
    return {
      items,
      idsOnly,
      end: false,
      next: { t: position.t, skip: position.skip + items.length },
    };
  }
  const firstSecond = secondOf(timeOf(first, order.prop));
  const lastSecond = secondOf(timeOf(last, order.prop));
  if (firstSecond !== lastSecond) {
    walk.link = undefined;
    return {
      items,
      idsOnly,
      end: false,
      next: { t: lastSecond, skip: 0 },
    };
  }
  // A link of an ids-only page would hand back thin messages.
  walk.link = !idsOnly && isAllowedMessagesLink(link) ? link : undefined;
  const skipped = secondOf(position.t) === firstSecond ? position.skip : 0;
  return {
    items,
    idsOnly,
    end: false,
    next: { t: firstSecond, skip: skipped + items.length },
  };
}

function validTime(
  message: GraphMessage,
  prop: "receivedDateTime" | "lastModifiedDateTime",
) {
  const ms = Date.parse(message[prop] ?? "");
  return Number.isFinite(ms) ? ms : null;
}

function timeOf(
  message: GraphMessage,
  prop: "receivedDateTime" | "lastModifiedDateTime",
) {
  const ms = Date.parse(message[prop] ?? "");
  if (!Number.isFinite(ms)) throw new Error("Invalid message date");
  return ms;
}

function secondOf(ms: number) {
  return Math.floor(ms / 1000) * 1000;
}

function isoSeconds(ms: number) {
  return `${new Date(secondOf(ms)).toISOString().slice(0, 19)}Z`;
}

function parseChange(cursor: string | null) {
  return cursor ? (JSON.parse(cursor) as ChangeCursor) : null;
}
