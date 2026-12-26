import { randomUUID } from "node:crypto";
import type { EngineAddressBook } from "@/generated/prisma/client";
import prisma from "@/utils/prisma";
import { createScopedLogger } from "@/utils/logger";
import { LocalMailSyncPausedError } from "@/utils/email/local-mail-sync-budget";
import {
  EngineHttpError,
  ingest,
  listAddressBooks,
  sendAddressBookPage,
} from "@/utils/engine/client";
import type { EngineClaimSubject } from "@/utils/engine/claim";
import { ensureEngineConnection } from "@/utils/engine/identity";
import { failureWaitMs } from "@/utils/engine/mail/reader";
import { claimLane, releaseLane, renewLane } from "@/utils/engine/outbox";
import type { RunClock } from "@/utils/engine/run-clock";
import {
  BookReadError,
  type BookPage,
  type BookRef,
  type BookSource,
} from "@/utils/engine/address-books/types";
import type { AddressBookListing } from "@/utils/engine/types";

const logger = createScopedLogger("engine-address-books");

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
// Our choice: a change run every 6 hours, a full run every 6 days (the
// providers' sync tokens last 7 days).
export const CHANGES_EVERY_MS = 6 * HOUR_MS;
export const FULL_EVERY_MS = 6 * DAY_MS;

const RESTART_CODES = new Set([
  "book_restart",
  "page_reused",
  "page_out_of_order",
]);
const UNKNOWN_CONNECTION_CODES = new Set([
  "connection_unavailable",
  "connection_forbidden",
  "person_forbidden",
]);

export type OpenBookSource = (connection: {
  id: string;
  source: string;
  sourceRowId: string;
}) => Promise<BookSource>;

class LeaseLost extends Error {}
// The mailbox was unlinked while a run was under way.
class Unlinked extends Error {}
class MailboxStops extends Error {
  readonly waitMs: number;
  constructor(waitMs: number) {
    super("mailbox stops");
    this.waitMs = waitMs;
  }
}

// One mailbox: find out what is wanted, then bring each due book one page at a
// time. Progress is saved after every page, so a stop at any point (time, a
// lost lease, a crash) is continued from there with the same result.
export async function runBookSync({
  connectionId,
  clock,
  openSource,
}: {
  connectionId: string;
  clock: RunClock;
  openSource: OpenBookSource;
}): Promise<{ ran: boolean }> {
  const connection = await prisma.engineConnection.findFirst({
    where: {
      id: connectionId,
      retiredAt: null,
      signedOut: false,
      source: { in: ["gmail", "microsoft_mail"] },
    },
  });
  if (!connection) return { ran: false };
  const link = await ensureEngineConnection({
    source: connection.source as "gmail" | "microsoft_mail",
    sourceRowId: connection.sourceRowId,
    now: clock.now(),
  });
  if (link?.connectionId !== connectionId) return { ran: false };

  await prisma.engineBookSync.createMany({
    data: [{ connectionId, nextAt: clock.now() }],
    skipDuplicates: true,
  });
  const state = await prisma.engineBookSync.findUniqueOrThrow({
    where: { connectionId },
  });
  const now = clock.now();
  if (state.nextAt > now || (state.holdUntil && state.holdUntil > now))
    return { ran: false };

  const lease = await claimLane(connectionId, now);
  if (!lease) return { ran: false };
  const subject: EngineClaimSubject = {
    personId: link.personId,
    orgId: link.orgId,
  };
  let nextAt = new Date(clock.now().getTime() + CHANGES_EVERY_MS);
  let holdUntil: Date | null = null;
  let tries = 0;
  try {
    const listing = await readListing(subject);
    // An engine without the routes: nothing is sent, and it is asked again later.
    if (!listing) {
      nextAt = new Date(clock.now().getTime() + HOUR_MS);
    } else {
      const source = await openSource(connection);
      const done = await syncBooks({
        connection,
        link,
        subject,
        listing,
        source,
        clock,
        lease,
      });
      nextAt = done.nextAt;
      holdUntil = done.holdUntil;
    }
  } catch (error) {
    if (error instanceof LeaseLost) {
      await dropRowsIfUnlinked(connectionId);
      return { ran: true };
    }
    if (error instanceof Unlinked) {
      await dropRowsIfUnlinked(connectionId);
      await releaseLane(lease);
      return { ran: true };
    }
    if (error instanceof MailboxStops) {
      holdUntil = new Date(clock.now().getTime() + error.waitMs);
      nextAt = holdUntil;
    } else if (error instanceof LocalMailSyncPausedError) {
      holdUntil = new Date(clock.now().getTime() + error.retryAfterMs);
      nextAt = holdUntil;
    } else {
      tries = state.tries + 1;
      logger.error("Address book sync failed", {
        connectionId,
        error: error instanceof Error ? error.name : "error",
        tries,
      });
      nextAt = new Date(clock.now().getTime() + failureWaitMs(tries));
    }
    await prisma.engineBookSync.updateMany({
      where: { connectionId },
      data: { nextAt, holdUntil, tries, leaseUntil: null },
    });
    await releaseLane(lease);
    await dropRowsIfUnlinked(connectionId);
    return { ran: true };
  }
  await prisma.engineBookSync.updateMany({
    where: { connectionId },
    data: { nextAt, holdUntil, tries: 0, leaseUntil: null },
  });
  await releaseLane(lease);
  await dropRowsIfUnlinked(connectionId);
  return { ran: true };
}

// A run that was under way when the mailbox was unlinked may have written
// rows after the unlinking removed them.
export async function dropRowsIfUnlinked(connectionId: string) {
  const retired = await prisma.engineConnection.count({
    where: { id: connectionId, retiredAt: { not: null } },
  });
  if (retired === 0) return;
  await prisma.$transaction([
    prisma.engineAddressBook.deleteMany({ where: { connectionId } }),
    prisma.engineBookSync.deleteMany({ where: { connectionId } }),
    prisma.engineContactLinkRead.deleteMany({ where: { connectionId } }),
  ]);
}

type Context = {
  connection: { id: string; source: string; sourceRowId: string };
  link: {
    personId: string;
    orgId: string;
    epoch: string;
    connectionId: string;
  };
  subject: EngineClaimSubject;
  listing: AddressBookListing;
  source: BookSource;
  clock: RunClock;
  lease: { lane: string; until: Date };
};

async function syncBooks(c: Context) {
  const rows = await prisma.engineAddressBook.findMany({
    where: { connectionId: c.connection.id },
  });
  const known = rows.map((r) => ({
    book: r.book,
    kind: r.kind as BookRef["kind"],
  }));
  const found = await c.source.discover(known);
  const now = c.clock.now();

  for (const ref of found.books) {
    const existing = rows.find((r) => r.book === ref.book);
    if (!existing) {
      await prisma.engineAddressBook.createMany({
        data: [
          {
            connectionId: c.connection.id,
            book: ref.book,
            kind: ref.kind,
            nextRunAt: now,
          },
        ],
        skipDuplicates: true,
      });
    } else if (
      existing.restKey &&
      existing.restKey !== c.source.grantKey(ref.kind)
    ) {
      // Linked again with a new grant.
      await prisma.engineAddressBook.updateMany({
        where: { connectionId: c.connection.id, book: ref.book },
        data: { restKey: null, nextRunAt: now },
      });
    }
  }
  // Permission given again (or the folder back) while the emptying run still
  // waits: it is dropped, and the book is read afresh.
  for (const row of rows) {
    if (row.runMode !== "empty") continue;
    if (!found.books.some((b) => b.book === row.book)) continue;
    await prisma.engineAddressBook.updateMany({
      where: { connectionId: row.connectionId, book: row.book },
      data: {
        runId: null,
        runMode: null,
        runPage: 0,
        runCursor: null,
        runToken: null,
        syncToken: null,
        restKey: null,
        nextRunAt: now,
      },
    });
    row.runMode = null;
    row.restKey = null;
  }
  // Permission taken back, or a folder that is gone: one full run without
  // entries. The book then rests until linked again, or is dropped. A list of
  // books that may be cut short never says a book is gone.
  for (const row of rows) {
    if (row.restKey || row.runMode === "empty") continue;
    const kindDenied = found.denied.includes(row.kind as BookRef["kind"]);
    const gone =
      !kindDenied &&
      found.complete !== false &&
      !found.books.some((b) => b.book === row.book);
    if (kindDenied || gone) await startEmptying(row, kindDenied, c);
  }

  const fresh = await prisma.engineAddressBook.findMany({
    where: { connectionId: c.connection.id },
    orderBy: { book: "asc" },
  });
  let holdUntil: Date | null = null;
  for (const book of fresh) {
    if (c.clock.expired()) break;
    if (book.restKey) continue;
    if (book.nextRunAt > c.clock.now() && !book.runId) continue;
    try {
      await runBook(book, c);
    } catch (error) {
      if (
        error instanceof LeaseLost ||
        error instanceof Unlinked ||
        error instanceof MailboxStops
      )
        throw error;
      if (error instanceof LocalMailSyncPausedError) throw error;
      if (error instanceof BookReadError) {
        const failure = error.failure;
        if (failure.kind === "limit") {
          throw new MailboxStops(
            failure.waitMs ?? failureWaitMs(book.tries + 1),
          );
        }
        if (failure.kind === "service_off") {
          // A setting of the project, not a permission: try again daily.
          holdUntil = new Date(c.clock.now().getTime() + DAY_MS);
          continue;
        }
      }
      await failBook(book, error, c);
    }
  }
  const due = (
    await prisma.engineAddressBook.findMany({
      where: { connectionId: c.connection.id, restKey: null },
      select: { nextRunAt: true },
    })
  ).map((b) => b.nextRunAt.getTime());
  const soonest = due.length
    ? Math.min(...due)
    : c.clock.now().getTime() + CHANGES_EVERY_MS;
  const nextAt = new Date(
    Math.max(
      holdUntil?.getTime() ?? 0,
      Math.min(soonest, c.clock.now().getTime() + CHANGES_EVERY_MS),
    ),
  );
  return { nextAt, holdUntil };
}

async function startEmptying(
  row: EngineAddressBook,
  denied: boolean,
  c: Context,
) {
  await prisma.engineAddressBook.updateMany({
    where: { connectionId: row.connectionId, book: row.book },
    data: {
      runId: randomUUID(),
      runMode: "empty",
      runPage: 0,
      runCursor: denied ? "rest" : "drop",
      runToken: null,
      nextRunAt: c.clock.now(),
    },
  });
}

async function runBook(initial: EngineAddressBook, c: Context) {
  let book = initial;
  let restarted = false;
  for (;;) {
    if (c.clock.expired()) return;
    await keepLane(c);
    if (!book.runId) book = await startRun(book, c);
    const run = { id: book.runId as string, mode: book.runMode as string };

    let page: BookPage;
    let final: boolean;
    if (run.mode === "empty") {
      page = { entries: [], removed: [], nextCursor: null, token: null };
      final = true;
    } else {
      try {
        page = await c.source.readPage({
          book: { book: book.book, kind: book.kind as BookRef["kind"] },
          mode: run.mode as "full" | "changes",
          syncToken: book.syncToken,
          cursor: book.runCursor,
        });
      } catch (error) {
        if (
          error instanceof BookReadError &&
          error.failure.kind === "expired_token"
        ) {
          if (restarted) throw error;
          restarted = true;
          book = await restartFull(book);
          continue;
        }
        if (error instanceof BookReadError && error.failure.kind === "gone") {
          // The folder is gone: a full run without entries, then the book goes.
          await startEmptying(book, false, c);
          book = await prisma.engineAddressBook.findUniqueOrThrow({
            where: {
              connectionId_book: {
                connectionId: book.connectionId,
                book: book.book,
              },
            },
          });
          continue;
        }
        if (error instanceof BookReadError && error.failure.kind === "denied") {
          await startEmptying(book, true, c);
          book = await prisma.engineAddressBook.findUniqueOrThrow({
            where: {
              connectionId_book: {
                connectionId: book.connectionId,
                book: book.book,
              },
            },
          });
          continue;
        }
        throw error;
      }
      final = page.nextCursor === null;
      if (page.entries.length + page.removed.length > 1000)
        throw new Error("page too large");
      if (final && page.token !== book.runToken) {
        // Held until the engine has taken the run.
        book = await updateBook(book, { runToken: page.token });
      }
    }

    // A read can be slow: the lane must still be ours, and the mailbox still
    // linked, when the page goes.
    await keepLane(c);
    let answer: Awaited<ReturnType<typeof sendAddressBookPage>>;
    try {
      answer = await post(book, run, page, final, c);
    } catch (error) {
      if (error instanceof EngineHttpError && RESTART_CODES.has(error.code)) {
        if (restarted) throw error;
        restarted = true;
        // An emptying run stays one: nothing is read again.
        book =
          run.mode === "empty"
            ? await restartEmpty(book)
            : await restartFull(book);
        continue;
      }
      throw error;
    }

    if (!final) {
      book = await updateBook(book, {
        runPage: book.runPage + 1,
        runCursor: page.nextCursor,
        tries: 0,
      });
      continue;
    }
    if (!answer.complete) throw new Error("engine did not complete the run");
    await finishRun(book, run, answer.entry_count, c);
    return;
  }
}

async function keepLane(c: Context) {
  if (!(await renewLane(c.lease, c.clock.now()))) throw new LeaseLost();
  const live = await prisma.engineConnection.count({
    where: { id: c.connection.id, retiredAt: null },
  });
  if (live === 0) throw new Unlinked();
}

async function post(
  book: EngineAddressBook,
  run: { id: string; mode: string },
  page: BookPage,
  final: boolean,
  c: Context,
) {
  const empty = run.mode === "empty";
  const request = {
    connection_id: c.connection.id,
    epoch: c.link.epoch,
    book: book.book,
    kind: book.kind as BookRef["kind"],
    mode: empty ? ("full" as const) : (run.mode as "full" | "changes"),
    run_id: run.id,
    ...(run.mode === "changes" ? { after: book.lastRunId ?? "" } : {}),
    page: book.runPage,
    final,
    entries: page.entries,
    removed: page.removed,
  };
  let introduced = false;
  for (;;) {
    try {
      return await sendAddressBookPage(c.subject, request);
    } catch (error) {
      if (
        error instanceof EngineHttpError &&
        UNKNOWN_CONNECTION_CODES.has(error.code) &&
        !introduced
      ) {
        // The engine learns a mailbox from its first batch; an empty one does.
        introduced = true;
        await ingest({
          person_id: c.link.personId,
          org_id: c.link.orgId,
          connection_id: c.connection.id,
          source: c.connection.source as "gmail" | "microsoft_mail",
          epoch: c.link.epoch,
          batch_id: randomUUID(),
          items: [],
        });
        continue;
      }
      throw error;
    }
  }
}

async function startRun(book: EngineAddressBook, c: Context) {
  const needsFull =
    !book.syncToken ||
    !book.lastRunId ||
    !book.lastFullAt ||
    c.clock.now().getTime() - book.lastFullAt.getTime() >= FULL_EVERY_MS ||
    engineWantsFull(book, c.listing);
  return await updateBook(book, {
    runId: randomUUID(),
    runMode: needsFull ? "full" : "changes",
    runPage: 0,
    runCursor: null,
    runToken: null,
  });
}

// The engine hides a book until a full run has ended, and may have lost a run.
function engineWantsFull(book: EngineAddressBook, listing: AddressBookListing) {
  if (!book.lastRunId) return true;
  const theirs = listing.books.find(
    (b) => b.connection_id === book.connectionId && b.book === book.book,
  );
  return !theirs || theirs.needs_full || theirs.last_run !== book.lastRunId;
}

function restartEmpty(book: EngineAddressBook) {
  return updateBook(book, {
    runId: randomUUID(),
    runMode: "empty",
    runPage: 0,
    runToken: null,
  });
}

function restartFull(book: EngineAddressBook) {
  return updateBook(book, {
    runId: randomUUID(),
    runMode: "full",
    runPage: 0,
    runCursor: null,
    runToken: null,
    // The token of the old line of changes is of no use any more.
    syncToken: null,
  });
}

async function finishRun(
  book: EngineAddressBook,
  run: { id: string; mode: string },
  entryCount: number,
  c: Context,
) {
  const now = c.clock.now();
  const where = {
    connectionId_book: { connectionId: book.connectionId, book: book.book },
  };
  if (run.mode === "empty") {
    if (book.runCursor === "drop") {
      await prisma.engineAddressBook.deleteMany({
        where: { connectionId: book.connectionId, book: book.book },
      });
      return;
    }
    await prisma.engineAddressBook.update({
      where,
      data: {
        syncToken: null,
        lastRunId: run.id,
        lastFullAt: now,
        runId: null,
        runMode: null,
        runPage: 0,
        runCursor: null,
        runToken: null,
        entryCount: 0,
        tries: 0,
        restKey: c.source.grantKey(book.kind as BookRef["kind"]),
      },
    });
    return;
  }
  await prisma.engineAddressBook.update({
    where,
    data: {
      // Saved only now: the engine has answered complete.
      syncToken: book.runToken,
      lastRunId: run.id,
      lastFullAt: run.mode === "full" ? now : book.lastFullAt,
      runId: null,
      runMode: null,
      runPage: 0,
      runCursor: null,
      runToken: null,
      entryCount,
      tries: 0,
      nextRunAt: new Date(now.getTime() + CHANGES_EVERY_MS),
    },
  });
}

async function failBook(book: EngineAddressBook, error: unknown, c: Context) {
  const tries = book.tries + 1;
  logger.error("Address book run failed", {
    connectionId: book.connectionId,
    error:
      error instanceof EngineHttpError
        ? `${error.status} ${error.code}`
        : error instanceof Error
          ? error.name
          : "error",
    tries,
  });
  const live =
    error instanceof EngineHttpError &&
    error.status === 409 &&
    error.code === "live_only";
  await prisma.engineAddressBook.updateMany({
    where: { connectionId: book.connectionId, book: book.book },
    data: {
      tries,
      nextRunAt: new Date(
        c.clock.now().getTime() + (live ? DAY_MS : failureWaitMs(tries)),
      ),
    },
  });
}

async function updateBook(
  book: EngineAddressBook,
  data: Partial<EngineAddressBook>,
) {
  return await prisma.engineAddressBook.update({
    where: {
      connectionId_book: { connectionId: book.connectionId, book: book.book },
    },
    data,
  });
}

// Whether the engine has the routes; null when it has not.
async function readListing(subject: EngineClaimSubject) {
  try {
    return await listAddressBooks(subject);
  } catch (error) {
    if (error instanceof EngineHttpError && error.status === 404) return null;
    throw error;
  }
}
