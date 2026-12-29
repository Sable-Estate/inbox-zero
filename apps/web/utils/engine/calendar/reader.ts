import type { calendar_v3 } from "@googleapis/calendar";
import type { Client } from "@microsoft/microsoft-graph-client";
import type { EngineMailItem, Prisma } from "@/generated/prisma/client";
import prisma from "@/utils/prisma";
import { createScopedLogger } from "@/utils/logger";
import {
  fetchGoogleCalendars,
  getCalendarClientWithRefresh as getGoogleCalendarClient,
  googleCalendarEnabled,
} from "@/utils/calendar/client";
import {
  fetchMicrosoftCalendars,
  getCalendarClientWithRefresh as getMicrosoftCalendarClient,
} from "@/utils/outlook/calendar-client";
import { syncCalendarMetadata } from "@/utils/calendar/sync-metadata";
import {
  ensureEngineConnection,
  type EngineLink,
} from "@/utils/engine/identity";
import {
  claimReader,
  failureWaitMs,
  isLeaseGuardFailure,
  LEASE_MS,
  leaseGuard,
  LeaseLost,
  nextVersion,
  type Lease,
} from "@/utils/engine/mail/lease";
import { batchRows } from "@/utils/engine/outbox";
import type { RunClock } from "@/utils/engine/run-clock";
import type { EngineItem } from "@/utils/engine/types";
import {
  deleteEventItem,
  mapGoogleEvent,
  mapMicrosoftEvent,
  type GoogleEvent,
  type MicrosoftEvent,
} from "@/utils/engine/calendar/calendar-map";
import { googleCalendarPages } from "@/utils/engine/calendar/google-read";
import { microsoftCalendarPages } from "@/utils/engine/calendar/microsoft-read";
import { classifyCalendarError } from "@/utils/engine/calendar/request";

const logger = createScopedLogger("engine-calendar");

const MINUTE_MS = 60 * 1000;
const DAY_MS = 24 * 60 * MINUTE_MS;
const QUIET_MS = 10 * MINUTE_MS;
const WAITING_BATCHES_LIMIT = 20;

type Outcome =
  | { kind: "done" }
  | { kind: "waiting" }
  | { kind: "rate-limit"; retryAfterMs: number };

class RateLimited extends Error {
  readonly retryAfterMs: number;
  constructor(retryAfterMs: number) {
    super("calendar rate limited");
    this.retryAfterMs = retryAfterMs;
  }
}

// The window moves daily: 12 months back to 12 months ahead, from the start of
// the UTC day, so repeats keep coming and events that ended before it go.
export function calendarWindow(now: Date) {
  const day = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()),
  );
  const after = new Date(day);
  after.setUTCMonth(after.getUTCMonth() - 12);
  const before = new Date(day);
  before.setUTCMonth(before.getUTCMonth() + 12);
  return { after, before };
}

// One pass over one linked calendar account: list the window of every enabled
// calendar, compare with what was sent, send the differences. Deletes come only
// after every calendar was listed to its last page.
export async function runCalendarReader(connectionId: string, clock: RunClock) {
  const connection = await prisma.engineConnection.findFirst({
    where: {
      id: connectionId,
      source: "calendar",
      retiredAt: null,
      // A signed-out connection still runs once to take its events out of the
      // index; with nothing stored there is nothing to do.
      OR: [{ signedOut: false }, { mailItems: { some: {} } }],
    },
  });
  if (!connection) return { ran: false };
  const link = await ensureEngineConnection({
    source: "calendar",
    sourceRowId: connection.sourceRowId,
    now: clock.now(),
  });
  if (link?.connectionId !== connectionId) return { ran: false };

  const bounds = calendarWindow(clock.now());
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
    const outcome = await new Pass({
      connectionId,
      sourceRowId: connection.sourceRowId,
      link,
      lease,
      clock,
      bounds,
      lastListAt: reader.changeCursor ? Number(reader.changeCursor) : 0,
    }).run();
    if (outcome.kind === "waiting") {
      next = { nextReadAt: new Date(clock.now().getTime() + MINUTE_MS) };
    } else if (outcome.kind === "rate-limit") {
      next = {
        nextReadAt: new Date(clock.now().getTime() + outcome.retryAfterMs),
      };
    } else {
      next = {
        tries: 0,
        nextReadAt: new Date(clock.now().getTime() + QUIET_MS),
      };
    }
  } catch (error) {
    if (error instanceof LeaseLost) return { ran: true };
    const tries = reader.tries + 1;
    logger.error("Calendar reader failed", {
      connectionId,
      error: error instanceof Error ? error.name : "error",
      tries,
    });
    next = {
      tries,
      nextReadAt: new Date(clock.now().getTime() + failureWaitMs(tries)),
    };
  }
  await prisma.engineMailReader.updateMany({
    where: { connectionId, leaseUntil: lease.until },
    data: { ...next, leaseUntil: null },
  });
  return { ran: true };
}

type PassContext = {
  connectionId: string;
  sourceRowId: string;
  link: EngineLink;
  lease: Lease;
  clock: RunClock;
  bounds: { after: Date; before: Date };
  lastListAt: number;
};

type Sent = { id: string; version: number; mark: string };

class Pass {
  private readonly c: PassContext;
  private readonly seen = new Set<string>();
  private stored = new Map<string, EngineMailItem>();
  private listStartMs = 0;
  // A calendar skipped after a lasting error leaves the pass partial: deletes
  // wait until every calendar was listed to its last page.
  private skipped = false;

  constructor(context: PassContext) {
    this.c = context;
  }

  async run(): Promise<Outcome> {
    const account = await prisma.calendarConnection.findFirst({
      where: { id: this.c.sourceRowId },
    });
    // An unlinked account takes its events out of the index; linking again
    // re-reads them.
    if (!account?.isConnected) {
      await this.loadStored();
      await this.deleteUnseen();
      return { kind: "done" };
    }

    const client = await this.client(account);
    const providerIds = await this.refreshCalendarList(account, client);
    const calendars = await prisma.calendar.findMany({
      where: { connectionId: account.id, isEnabled: true },
      orderBy: [{ primary: "desc" }, { id: "asc" }],
    });
    await this.loadStored();
    this.listStartMs = this.c.clock.now().getTime();
    await this.commit({ reader: { ...this.c.bounds } });

    try {
      for (const calendar of calendars) {
        if (await this.outboxFull()) return { kind: "waiting" };
        await this.listCalendar(
          client,
          account.provider,
          calendar,
          providerIds,
        );
      }
      if (await this.outboxFull()) return { kind: "waiting" };
      if (!this.skipped) await this.deleteUnseen();
      return { kind: "done" };
    } catch (error) {
      if (error instanceof RateLimited) {
        return { kind: "rate-limit", retryAfterMs: error.retryAfterMs };
      }
      throw error;
    }
  }

  private async client(account: {
    id: string;
    provider: string;
    accessToken: string | null;
    refreshToken: string | null;
    expiresAt: Date | null;
    emailAccountId: string;
  }): Promise<calendar_v3.Calendar | Client> {
    const params = {
      accessToken: account.accessToken,
      refreshToken: account.refreshToken,
      expiresAt: account.expiresAt?.getTime() ?? null,
      emailAccountId: account.emailAccountId,
      connectionId: account.id,
      logger,
    };
    return account.provider === "google"
      ? await getGoogleCalendarClient(params)
      : await getMicrosoftCalendarClient(params);
  }

  // Once a day, read the account's calendar list again so new calendars are
  // found. Never provider.syncCalendars: its error path unlinks the account.
  private async refreshCalendarList(
    account: { id: string; provider: string },
    client: calendar_v3.Calendar | Client,
  ): Promise<Set<string> | null> {
    if (this.c.clock.now().getTime() - this.c.lastListAt < DAY_MS) return null;
    const provider = account.provider === "google" ? "google" : "microsoft";
    try {
      const ids = await this.readCalendarList(account, client, provider);
      await this.commit({
        reader: { changeCursor: String(this.c.clock.now().getTime()) },
      });
      return ids;
    } catch (error) {
      const failure = classifyCalendarError(error, provider);
      if (failure.kind === "rate-limit") {
        throw new RateLimited(failure.retryAfterMs);
      }
      logger.warn("Calendar list refresh failed", {
        connectionId: this.c.connectionId,
        error: error instanceof Error ? error.name : "error",
      });
      return null;
    }
  }

  private async readCalendarList(
    account: { id: string },
    client: calendar_v3.Calendar | Client,
    provider: "google" | "microsoft",
  ): Promise<Set<string>> {
    if (provider === "google") {
      const calendars = await fetchGoogleCalendars(
        client as calendar_v3.Calendar,
        logger,
      );
      await syncCalendarMetadata(
        account.id,
        calendars.map((calendar) => ({
          calendarId: calendar.id,
          name: calendar.summary,
          description: calendar.description,
          timezone: calendar.timeZone,
          primary: calendar.primary,
          isEnabled: googleCalendarEnabled(calendar),
        })),
        "refresh",
      );
      return new Set(
        calendars
          .map((calendar) => calendar.id)
          .filter((id): id is string => !!id),
      );
    }
    const calendars = await fetchMicrosoftCalendars(client as Client, logger);
    await syncCalendarMetadata(
      account.id,
      calendars.map((calendar) => ({
        calendarId: calendar.id,
        name: calendar.name,
        primary: calendar.isDefaultCalendar,
      })),
      "refresh",
    );
    return new Set(
      calendars
        .map((calendar) => calendar.id)
        .filter((id): id is string => !!id),
    );
  }

  private async listCalendar(
    client: calendar_v3.Calendar | Client,
    provider: string,
    calendar: { calendarId: string },
    providerIds: Set<string> | null,
  ): Promise<void> {
    // A calendar no longer in the account's own list counts as empty.
    if (providerIds && !providerIds.has(calendar.calendarId)) return;
    const isGoogle = provider === "google";
    const pages = isGoogle
      ? googleCalendarPages({
          client: client as calendar_v3.Calendar,
          calendarId: calendar.calendarId,
          after: this.c.bounds.after,
          before: this.c.bounds.before,
        })
      : microsoftCalendarPages({
          client: client as Client,
          calendarId: calendar.calendarId,
          after: this.c.bounds.after,
          before: this.c.bounds.before,
        });
    try {
      for await (const page of pages) {
        await this.keepLease();
        await this.consumePage(page, isGoogle);
      }
    } catch (error) {
      if (error instanceof LeaseLost) throw error;
      const failure = classifyCalendarError(
        error,
        isGoogle ? "google" : "microsoft",
      );
      // 404/410: the calendar is gone and counts as empty.
      if (failure.kind === "gone") return;
      // 429 and the like: the whole account waits, the pass stops.
      if (failure.kind === "rate-limit") {
        throw new RateLimited(failure.retryAfterMs);
      }
      // A lasting error on this one calendar (403, a revoked share): skip it
      // with its stored events left as they are, let the others go on, and try
      // it again on a later pass.
      this.skipped = true;
      logger.warn("Calendar skipped after a lasting error", {
        connectionId: this.c.connectionId,
        error: error instanceof Error ? error.name : "error",
      });
      return;
    }
  }

  private async loadStored() {
    this.stored = new Map(
      (
        await prisma.engineMailItem.findMany({
          where: { connectionId: this.c.connectionId },
        })
      ).map((row) => [row.messageId, row]),
    );
  }

  private async consumePage(
    page: GoogleEvent[] | MicrosoftEvent[],
    isGoogle: boolean,
  ) {
    const sent: Sent[] = [];
    const items: EngineItem[] = [];
    for (const raw of page) {
      const mapped = isGoogle
        ? mapGoogleEvent(raw as GoogleEvent, 0, this.c.connectionId)
        : mapMicrosoftEvent(raw as MicrosoftEvent, 0, this.c.connectionId);
      if (!mapped) continue;
      const id = mapped.item.item_id;
      // The main calendar's copy wins, then by Calendar row id.
      if (this.seen.has(id)) continue;
      this.seen.add(id);
      const row = this.stored.get(id);
      if (row && row.version !== null && row.mark === mapped.mark) continue;
      const version = nextVersion(
        row ?? ({ version: null } as EngineMailItem),
        this.listStartMs,
      );
      items.push({ ...mapped.item, version });
      sent.push({ id, version, mark: mapped.mark });
      this.stored.set(id, {
        ...(row ?? { connectionId: this.c.connectionId, messageId: id }),
        version: BigInt(version),
        mark: mapped.mark,
      } as EngineMailItem);
    }
    if (sent.length > 0) {
      // A stop here loses nothing: the next pass re-lists and re-sends.
      await this.commit({ sent, items });
    }
  }

  private async deleteUnseen() {
    const removed: string[] = [];
    const items: EngineItem[] = [];
    const now = this.c.clock.now().getTime();
    for (const [id, row] of this.stored) {
      if (this.seen.has(id)) continue;
      removed.push(id);
      if (row.version !== null) {
        items.push(deleteEventItem(id, nextVersion(row, now)));
      }
    }
    if (removed.length > 0) await this.commit({ removed, items });
  }

  // One transaction, only while this run still holds the lease.
  private async commit(change: {
    reader?: Prisma.EngineMailReaderUpdateManyMutationInput;
    sent?: Sent[];
    removed?: string[];
    items?: EngineItem[];
  }) {
    const { connectionId } = this.c;
    const where = { connectionId };
    const now = this.c.clock.now();
    const statements: Prisma.PrismaPromise<unknown>[] = [
      leaseGuard(this.c.lease),
      prisma.engineMailReader.updateMany({
        where,
        data: change.reader ?? {},
      }),
    ];
    if (change.sent?.length) {
      statements.push(
        prisma.engineMailItem.createMany({
          data: change.sent.map((s) => ({
            connectionId,
            messageId: s.id,
            version: s.version,
            mark: s.mark,
            files: 0,
            due: 0,
          })),
          skipDuplicates: true,
        }),
      );
      for (const s of change.sent) {
        statements.push(
          prisma.engineMailItem.updateMany({
            where: { ...where, messageId: s.id },
            data: { version: s.version, mark: s.mark, files: 0, due: 0 },
          }),
        );
      }
    }
    if (change.removed?.length) {
      statements.push(
        prisma.engineMailItem.deleteMany({
          where: { ...where, messageId: { in: change.removed } },
        }),
      );
    }
    if (change.items?.length) {
      statements.push(
        prisma.engineOutbox.createMany({
          data: batchRows(this.c.link, change.items, now),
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
