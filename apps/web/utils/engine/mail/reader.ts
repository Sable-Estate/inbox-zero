import type { Prisma } from "@/generated/prisma/client";
import type { EngineMailItem } from "@/generated/prisma/client";
import type { gmail_v1 } from "@googleapis/gmail";
import prisma from "@/utils/prisma";
import { createScopedLogger } from "@/utils/logger";
import { getGmailClientForEmail } from "@/utils/email-account-client";
import { LocalMailSyncPausedError } from "@/utils/email/local-mail-sync-budget";
import {
  captureGmailMailHistoryCursor,
  getGmailMailBackfillPage,
  getGmailMailChangesPage,
} from "@/utils/gmail/local-mail-sync";
import { extractErrorInfo } from "@/utils/gmail/retry";
import {
  ensureEngineConnection,
  type EngineLink,
} from "@/utils/engine/identity";
import { batchRows } from "@/utils/engine/outbox";
import { messagesWantedByProjects } from "@/utils/projects/wanted";
import type { RunClock } from "@/utils/engine/run-clock";
import type { EngineItem } from "@/utils/engine/types";
import {
  MESSAGES_PER_RESERVATION,
  readGmailMessages,
  readUserLabelNames,
} from "@/utils/engine/mail/gmail-read";
import {
  deleteItems,
  isKeptOut,
  mapGmailMessage,
  sentAtMs,
} from "@/utils/engine/mail/gmail-map";

const logger = createScopedLogger("engine-mail");

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const QUIET_MS = 2 * MINUTE_MS;
const LEASE_MS = 5 * MINUTE_MS;
const PAGE = 100;
const WAITING_BATCHES_LIMIT = 20;
// Mail that arrives before the first catch-up page has its change cursor is
// still inside the list.
const BEFORE_MARGIN_MS = 30 * 24 * HOUR_MS;

export const DUE = { none: 0, again: 1, catchup: 2, changed: 3 } as const;

class LeaseLost extends Error {}

type Lease = { connectionId: string; until: Date };
type Outcome = "idle" | "more" | "waiting";

export function startingBounds(start: Date) {
  const after = new Date(start);
  after.setUTCMonth(after.getUTCMonth() - 12);
  return { after, before: new Date(start.getTime() + BEFORE_MARGIN_MS) };
}

// One pass over one mailbox: changes, reads, catch-up pages. Every step saves
// its cursor and its rows together while the lease holds, so a stop at any
// point loses nothing.
export async function runMailReader(connectionId: string, clock: RunClock) {
  const connection = await prisma.engineConnection.findFirst({
    where: {
      id: connectionId,
      source: "gmail",
      retiredAt: null,
      signedOut: false,
    },
  });
  if (!connection) return { ran: false };
  const link = await ensureEngineConnection({
    source: "gmail",
    sourceRowId: connection.sourceRowId,
    now: clock.now(),
  });
  if (link?.connectionId !== connectionId) return { ran: false };

  const bounds = startingBounds(clock.now());
  await prisma.engineMailReader.createMany({
    data: [{ connectionId, ...bounds, nextReadAt: clock.now() }],
    skipDuplicates: true,
  });
  const lease = await claimReader(connectionId, clock.now());
  if (!lease) return { ran: false };
  const reader = await prisma.engineMailReader.findUniqueOrThrow({
    where: { connectionId },
  });

  let next: Prisma.EngineMailReaderUpdateManyMutationInput;
  try {
    const gmail = await getGmailClientForEmail({
      emailAccountId: connection.sourceRowId,
      logger,
    });
    const outcome = await new Pass({
      connectionId,
      emailAccountId: connection.sourceRowId,
      link,
      gmail,
      lease,
      clock,
      state: reader,
    }).run();
    const wait = outcome === "more" ? 0 : QUIET_MS;
    next = { tries: 0, nextReadAt: new Date(clock.now().getTime() + wait) };
  } catch (error) {
    if (error instanceof LeaseLost) return { ran: true };
    if (error instanceof LocalMailSyncPausedError) {
      next = {
        nextReadAt: new Date(clock.now().getTime() + error.retryAfterMs),
      };
    } else {
      const tries = reader.tries + 1;
      logger.error("Mail reader failed", {
        connectionId,
        error: error instanceof Error ? error.name : "error",
        tries,
      });
      next = {
        tries,
        nextReadAt: new Date(clock.now().getTime() + failureWaitMs(tries)),
      };
    }
  }
  await prisma.engineMailReader.updateMany({
    where: { connectionId, leaseUntil: lease.until },
    data: { ...next, leaseUntil: null },
  });
  return { ran: true };
}

export function failureWaitMs(tries: number) {
  return Math.min(30_000 * 2 ** Math.max(tries - 1, 0), HOUR_MS);
}

type Commit = {
  reader?: Prisma.EngineMailReaderUpdateManyMutationInput;
  due?: { ids: string[]; due: number };
  sent?: { id: string; version: number; mark: string; files: number }[];
  unchanged?: string[];
  removed?: string[];
  items?: EngineItem[];
  allSentAgain?: boolean;
};

type PassContext = {
  connectionId: string;
  emailAccountId: string;
  link: EngineLink;
  gmail: gmail_v1.Gmail;
  lease: Lease;
  clock: RunClock;
  state: {
    after: Date;
    before: Date;
    changeCursor: string | null;
    catchupCursor: string | null;
    catchupDone: boolean;
  };
};

class Pass {
  private userLabels: Map<string, string> | null = null;
  private readonly c: PassContext;
  constructor(context: PassContext) {
    this.c = context;
  }

  async run(): Promise<Outcome> {
    const { clock } = this.c;
    await this.changes();
    for (;;) {
      if (clock.expired()) return "more";
      await this.keepLease();
      const changed = await this.take(DUE.changed);
      if (changed.length > 0) {
        if (await this.outboxFull()) return "waiting";
        await this.readRows(changed, "current");
        continue;
      }
      const catchup = await this.take(DUE.catchup);
      if (catchup.length > 0) {
        if (await this.outboxFull()) return "waiting";
        await this.readRows(catchup, "backfill");
        continue;
      }
      if (!this.c.state.catchupDone) {
        await this.catchUpPage();
        continue;
      }
      const again = await this.take(DUE.again);
      if (again.length === 0) return "idle";
      if (await this.outboxFull()) return "waiting";
      await this.readRows(again, "backfill");
    }
  }

  private async changes() {
    const { c } = this;
    while (c.state.changeCursor && !c.clock.expired()) {
      await this.keepLease();
      const page = await getGmailMailChangesPage({
        emailAccountId: c.emailAccountId,
        gmail: c.gmail,
        logger,
        after: c.state.after,
        before: c.state.before,
        limit: PAGE,
        cursor: c.state.changeCursor,
        priority: "current",
      });
      if (page.resetRequired) return await this.startAgain();
      const deleted = new Set(page.confirmedDeletedMessageIds);
      const gone = await prisma.engineMailItem.findMany({
        where: {
          connectionId: c.connectionId,
          messageId: { in: [...deleted] },
        },
      });
      const version = this.versionNow();
      await this.commit({
        reader: { changeCursor: page.cursor },
        due: {
          ids: page.messageIds.filter((id) => !deleted.has(id)),
          due: DUE.changed,
        },
        removed: [...deleted],
        items: gone
          .filter((row) => row.version !== null)
          .flatMap((row) =>
            deleteItems(row.messageId, row.files, nextVersion(row, version)),
          ),
      });
      c.state.changeCursor = page.cursor;
      if (!page.hasMore) return;
    }
  }

  // The change cursor is too old: list the mailbox again and check what was sent.
  private async startAgain() {
    const { c } = this;
    const before = new Date(c.clock.now().getTime() + BEFORE_MARGIN_MS);
    const changeCursor = await captureGmailMailHistoryCursor({
      emailAccountId: c.emailAccountId,
      gmail: c.gmail,
      logger,
      after: c.state.after,
      before,
    });
    await this.commit({
      reader: { before, changeCursor, catchupCursor: null, catchupDone: false },
      allSentAgain: true,
    });
    Object.assign(c.state, {
      before,
      changeCursor,
      catchupCursor: null,
      catchupDone: false,
    });
  }

  private async catchUpPage() {
    const { c } = this;
    let page: Awaited<ReturnType<typeof getGmailMailBackfillPage>>;
    try {
      page = await getGmailMailBackfillPage({
        emailAccountId: c.emailAccountId,
        gmail: c.gmail,
        logger,
        after: c.state.after,
        before: c.state.before,
        limit: PAGE,
        cursor: c.state.catchupCursor ?? undefined,
        priority: "backfill",
      });
    } catch (error) {
      if (!c.state.catchupCursor || !cursorRefused(error)) throw error;
      // Known ids are skipped when the list goes again from the start.
      await this.commit({ reader: { catchupCursor: null } });
      c.state.catchupCursor = null;
      return;
    }
    const catchupCursor = page.nextCursor ?? null;
    const changeCursor = c.state.changeCursor ?? page.historyCursor;
    await this.commit({
      reader: { catchupCursor, catchupDone: !catchupCursor, changeCursor },
      due: { ids: page.messageIds, due: DUE.catchup },
    });
    Object.assign(c.state, {
      catchupCursor,
      catchupDone: !catchupCursor,
      changeCursor,
    });
  }

  private async readRows(
    rows: EngineMailItem[],
    priority: "current" | "backfill",
  ) {
    const { c } = this;
    const readAt = this.versionNow();
    const reads = await readGmailMessages({
      gmail: c.gmail,
      emailAccountId: c.emailAccountId,
      ids: rows.map((r) => r.messageId),
      priority,
    });
    const labels = reads.some((r) => !r.gone)
      ? await this.labelNames(priority)
      : new Map<string, string>();
    const byId = new Map(rows.map((r) => [r.messageId, r]));
    const wanted = await messagesWantedByProjects(
      c.connectionId,
      rows.map((r) => r.messageId),
    );
    const out: Required<
      Pick<Commit, "sent" | "unchanged" | "removed" | "items">
    > = {
      sent: [],
      unchanged: [],
      removed: [],
      items: [],
    };
    for (const read of reads) {
      const row = byId.get(read.id) as EngineMailItem;
      const version = nextVersion(row, readAt);
      if (read.gone || isKeptOut(read.message)) {
        out.removed.push(read.id);
        if (row.version !== null) {
          out.items.push(...deleteItems(read.id, row.files, version));
        }
      } else if (row.version !== null && row.mark === read.message.historyId) {
        out.unchanged.push(read.id);
      } else if (
        row.version === null &&
        sentAtMs(read.message) < c.state.after.getTime() &&
        !wanted.has(read.id)
      ) {
        out.removed.push(read.id);
      } else {
        const mapped = mapGmailMessage({
          message: read.message,
          userLabels: labels,
          version,
        });
        out.items.push(...mapped.items);
        out.sent.push({
          id: read.id,
          version,
          mark: mapped.mark,
          files: mapped.files,
        });
      }
    }
    await this.commit(out);
  }

  // One transaction, only while this run still holds the lease.
  private async commit(change: Commit) {
    const { c } = this;
    const where = { connectionId: c.connectionId };
    const now = c.clock.now();
    const statements: Prisma.PrismaPromise<unknown>[] = [
      leaseGuard(c.lease),
      prisma.engineMailReader.updateMany({
        where,
        data: change.reader ?? {},
      }),
    ];
    if (change.due && change.due.ids.length > 0) {
      const data = change.due.ids.map((messageId) => ({
        ...where,
        messageId,
        due: change.due!.due,
      }));
      statements.push(
        prisma.engineMailItem.createMany({ data, skipDuplicates: true }),
      );
      // A changed message is read again whatever its row says.
      if (change.due.due === DUE.changed) {
        statements.push(
          prisma.engineMailItem.updateMany({
            where: { ...where, messageId: { in: change.due.ids } },
            data: { due: DUE.changed },
          }),
        );
      }
    }
    for (const s of change.sent ?? []) {
      statements.push(
        prisma.engineMailItem.updateMany({
          where: { ...where, messageId: s.id },
          data: {
            version: s.version,
            mark: s.mark,
            files: s.files,
            due: DUE.none,
          },
        }),
      );
    }
    if (change.unchanged?.length) {
      statements.push(
        prisma.engineMailItem.updateMany({
          where: { ...where, messageId: { in: change.unchanged } },
          data: { due: DUE.none },
        }),
      );
    }
    if (change.removed?.length) {
      statements.push(
        prisma.engineMailItem.deleteMany({
          where: { ...where, messageId: { in: change.removed } },
        }),
      );
    }
    if (change.allSentAgain) {
      statements.push(
        prisma.engineMailItem.updateMany({
          where: { ...where, version: { not: null }, due: DUE.none },
          data: { due: DUE.again },
        }),
      );
    }
    if (change.items?.length) {
      statements.push(
        prisma.engineOutbox.createMany({
          data: batchRows(c.link, change.items, now),
        }),
      );
    }
    try {
      await prisma.$transaction(statements);
    } catch (error) {
      if (isLeaseGuardFailure(error)) throw new LeaseLost();
      throw error;
    }
  }

  private take(due: number) {
    return prisma.engineMailItem.findMany({
      where: { connectionId: this.c.connectionId, due },
      orderBy: { seq: "asc" },
      take: MESSAGES_PER_RESERVATION,
    });
  }

  private async outboxFull() {
    const waiting = await prisma.engineOutbox.count({
      where: {
        connectionId: this.c.connectionId,
        kind: "batch",
        parkedCode: null,
      },
    });
    return waiting >= WAITING_BATCHES_LIMIT;
  }

  private async labelNames(priority: "current" | "backfill") {
    this.userLabels ??= await readUserLabelNames({
      gmail: this.c.gmail,
      emailAccountId: this.c.emailAccountId,
      priority,
    });
    return this.userLabels;
  }

  private versionNow() {
    return this.c.clock.now().getTime();
  }

  private async keepLease() {
    const { lease, clock } = this.c;
    const until = new Date(clock.now().getTime() + LEASE_MS);
    const { count } = await prisma.engineMailReader.updateMany({
      where: { connectionId: lease.connectionId, leaseUntil: lease.until },
      data: { leaseUntil: until },
    });
    if (count === 0) throw new LeaseLost();
    lease.until = until;
  }
}

function nextVersion(row: EngineMailItem, readAt: number) {
  return Math.max(readAt, Number(row.version ?? 0) + 1);
}

function cursorRefused(error: unknown) {
  return (
    (error instanceof Error &&
      error.message === "Invalid local mail sync cursor") ||
    extractErrorInfo(error).status === 400
  );
}

async function claimReader(connectionId: string, now: Date) {
  const until = new Date(now.getTime() + LEASE_MS);
  const { count } = await prisma.engineMailReader.updateMany({
    where: {
      connectionId,
      OR: [{ leaseUntil: null }, { leaseUntil: { lt: now } }],
    },
    data: { leaseUntil: until },
  });
  return count > 0 ? { connectionId, until } : null;
}

// Fails (and so rolls back the whole transaction) unless this run still holds
// the lease; the row stays locked until the transaction ends.
function leaseGuard(lease: Lease) {
  return prisma.$queryRaw`
    SELECT 1 / count(*)::int AS held FROM (
      SELECT 1 FROM "EngineMailReader"
      WHERE "connectionId" = ${lease.connectionId}
        AND "leaseUntil" = ${lease.until.toISOString()}::timestamp
      FOR UPDATE) locked`;
}

function isLeaseGuardFailure(error: unknown) {
  return error instanceof Error && /division by zero/i.test(error.message);
}
