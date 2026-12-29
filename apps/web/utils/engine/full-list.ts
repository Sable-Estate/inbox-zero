import { randomUUID } from "node:crypto";
import type { EngineConnection, Prisma } from "@/generated/prisma/client";
import prisma from "@/utils/prisma";
import { createScopedLogger } from "@/utils/logger";
import { EngineHttpError, ingest, reconcile } from "@/utils/engine/client";
import { getEngineFeed, type FeedConnection } from "@/utils/engine/feed";
import { ensureEngineConnection } from "@/utils/engine/identity";
import { batchRows, renewLane, type Lease } from "@/utils/engine/outbox";
import type { RunClock } from "@/utils/engine/run-clock";
import type { EngineSource } from "@/utils/engine/types";

const logger = createScopedLogger("engine-full-list");

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const HOLD_MS = 10 * 60 * 1000;
const LISTS_BEFORE_LONG_HOLD = 3;
const READ_CHUNK = 100;
// The engine does not go on with this list; only a new one can end.
const RESTART_CODES = new Set([
  "reconcile_restart",
  "reconcile_expired",
  "page_out_of_order",
  "page_reused",
  "duplicate_inventory_item",
]);
const UNKNOWN_CONNECTION_CODES = new Set([
  "connection_unavailable",
  "connection_forbidden",
  "person_forbidden",
]);

type ListState =
  | { phase: "listing"; id: string; page: number; cursor: string | null }
  | { phase: "reading"; id: string };

class RestartList extends Error {}
class LeaseLost extends Error {}

// Sends the engine the id and version of everything the feed has, then sends
// again what the engine says is missing or stale. The list keeps its place
// after every page, so a run that stops (time, a failure) is followed by one
// that goes on; only the engine saying the list no longer fits starts over.
export async function runFullList(
  connectionId: string,
  lease: Lease,
  clock: RunClock,
) {
  const connection = await prisma.engineConnection.findFirst({
    where: { id: connectionId, retiredAt: null, signedOut: false },
  });
  const person = connection
    ? await prisma.enginePerson.findFirst({
        where: { id: connection.personId, retiredAt: null },
      })
    : null;
  const feed = connection && getEngineFeed(connection.source as EngineSource);
  if (!connection || !person || !feed) return { started: false, done: false };

  const feedConnection: FeedConnection = {
    connectionId,
    personId: person.id,
    userId: person.userId,
    source: connection.source as EngineSource,
    sourceRowId: connection.sourceRowId,
  };
  const subject = { personId: person.id, orgId: person.orgId };

  const saved = loadList(connection);
  if (!saved) {
    // Items still in the outbox would only be listed as missing.
    const waiting = await prisma.engineOutbox.count({
      where: { connectionId, parkedCode: null },
    });
    if (waiting > 0) return { started: false, done: false };
    await dropListItems();
  }
  const state: ListState = saved ?? {
    phase: "listing",
    id: randomUUID(),
    page: 0,
    cursor: null,
  };
  const startedAt = saved
    ? (connection.listStartedAt ?? clock.now())
    : clock.now();
  // The lane waits from the start of the list, however long its pages take.
  const holdUntil = new Date(
    startedAt.getTime() +
      (connection.listFailed >= LISTS_BEFORE_LONG_HOLD ? HOUR_MS : HOLD_MS),
  );
  let introduced = false;

  try {
    return { started: true, done: await runToEnd() };
  } catch (error) {
    if (error instanceof LeaseLost) return { started: true, done: false };
    throw error;
  }

  async function runToEnd() {
    try {
      const ended = state.phase === "reading" || (await listPages(state));
      // Out of time, or a batch goes first; the next run goes on.
      if (!ended || !(await queueWantedItems())) return false;
    } catch (error) {
      if (error instanceof LeaseLost) throw error;
      if (error instanceof RestartList) {
        await startOver();
        return false;
      }
      // Only a code is logged; titles and addresses never are.
      logger.error("Full list paused", {
        code: error instanceof EngineHttpError ? error.code : "feed_failed",
        status: error instanceof EngineHttpError ? error.status : undefined,
      });
      await save({ nextFullListAt: new Date(clock.now().getTime() + HOUR_MS) });
      return false;
    }
    await save({
      ...clearedList,
      listFailed: 0,
      holdUntil: null,
      lastFullListAt: clock.now(),
      nextFullListAt: new Date(clock.now().getTime() + DAY_MS),
    });
    return true;
  }

  // true: the engine has the last page.
  async function listPages(listing: Extract<ListState, { phase: "listing" }>) {
    for (;;) {
      if (clock.expired()) return false;
      await keepLane();
      const { items, nextCursor } = await feed!.listItems(
        feedConnection,
        listing.cursor,
      );
      await keepLane();
      const final = nextCursor === null;
      const answer = await reconcilePage(listing, final, items);
      const named = new Set([...answer.missing, ...answer.stale]);
      const wanted = items.filter((i) => named.has(i.itemId));
      if (wanted.length > 0) {
        // A page asked again after a stop finds its rows already there.
        await prisma.engineListItem.createMany({
          data: wanted.map((i) => ({
            connectionId,
            listId: listing.id,
            itemId: i.itemId,
            version: i.version,
          })),
          skipDuplicates: true,
        });
      }
      if (final) {
        await save({
          listId: listing.id,
          listReading: true,
          listStartedAt: startedAt,
          holdUntil: null,
        });
        return true;
      }
      listing.page++;
      listing.cursor = nextCursor;
      await save({
        listId: listing.id,
        listPage: listing.page,
        listCursor: listing.cursor,
        listReading: false,
        listStartedAt: startedAt,
        holdUntil,
        nextFullListAt: clock.now(),
      });
      if (await batchGoesFirst()) return false;
    }
  }

  async function reconcilePage(
    listing: Extract<ListState, { phase: "listing" }>,
    final: boolean,
    items: { itemId: string; version: number }[],
  ) {
    const request = {
      connection_id: connectionId,
      epoch: connection!.epoch,
      reconcile_id: listing.id,
      page: listing.page,
      final,
      items: items.map((i) => ({ item_id: i.itemId, version: i.version })),
    };
    try {
      return await reconcile(subject, request);
    } catch (error) {
      if (!(error instanceof EngineHttpError)) throw error;
      if (RESTART_CODES.has(error.code)) throw new RestartList();
      if (!UNKNOWN_CONNECTION_CODES.has(error.code) || introduced) throw error;
      // The engine learns a connection from its first batch; an empty one does.
      introduced = true;
      await introduce();
      // Nothing of this list was seen by the engine yet: ask again.
      if (listing.page > 0) throw new RestartList();
      return await reconcile(subject, request);
    }
  }

  async function introduce() {
    await ingest({
      person_id: person!.id,
      org_id: person!.orgId,
      connection_id: connectionId,
      source: feedConnection.source,
      epoch: connection!.epoch,
      batch_id: randomUUID(),
      items: [],
    });
  }

  // true: everything wanted is queued.
  async function queueWantedItems() {
    const parked = await parkedVersions(connectionId);
    for (;;) {
      const rows = await prisma.engineListItem.findMany({
        where: { connectionId, listId: state.id },
        orderBy: { itemId: "asc" },
        take: READ_CHUNK,
      });
      if (rows.length === 0) return true;
      if (clock.expired()) return false;
      await keepLane();
      const ids = rows
        .filter(
          (r) => !alreadyParked(parked.get(r.itemId), r.version, clock.now()),
        )
        .map((r) => r.itemId);
      const items =
        ids.length > 0 ? await feed!.readItems(feedConnection, ids) : [];
      const link = await ensureEngineConnection({
        source: feedConnection.source,
        sourceRowId: feedConnection.sourceRowId,
        now: clock.now(),
      });
      // Unlinked, or linked to another account, while the list ran.
      if (link?.connectionId !== connectionId) return false;
      await keepLane();
      // Together, so a stop neither loses an item nor queues it twice.
      await prisma.$transaction([
        prisma.engineOutbox.createMany({
          data: batchRows(link, items, clock.now()),
        }),
        prisma.engineListItem.deleteMany({
          where: {
            connectionId,
            listId: state.id,
            itemId: { in: rows.map((r) => r.itemId) },
          },
        }),
      ]);
    }
  }

  async function startOver() {
    const failed = connection!.listFailed + 1;
    const now = clock.now();
    if (failed >= LISTS_BEFORE_LONG_HOLD) {
      logger.error("Full list could not end three times", { connectionId });
    }
    await save({
      ...clearedList,
      listFailed: failed,
      holdUntil:
        failed >= LISTS_BEFORE_LONG_HOLD
          ? new Date(now.getTime() + HOUR_MS)
          : null,
      // A new list at most once an hour.
      nextFullListAt: new Date(
        Math.max(now.getTime(), startedAt.getTime() + HOUR_MS),
      ),
    });
    await dropListItems();
  }

  // Checked after a page only, so that a list always gets one page further.
  async function batchGoesFirst() {
    if (clock.now() < holdUntil) return false;
    const due = await prisma.engineOutbox.count({
      where: {
        connectionId,
        parkedCode: null,
        nextTryAt: { lte: clock.now() },
      },
    });
    return due > 0;
  }

  async function dropListItems() {
    await prisma.engineListItem.deleteMany({ where: { connectionId } });
  }

  async function keepLane() {
    if (!(await renewLane(lease, clock.now()))) throw new LeaseLost();
  }

  // Only while this run still holds the lane.
  async function save(data: Prisma.EngineConnectionUpdateManyMutationInput) {
    const { count } = await prisma.engineConnection.updateMany({
      where: { id: connectionId, leaseUntil: lease.until },
      data,
    });
    if (count === 0) throw new LeaseLost();
  }
}

const clearedList = {
  listId: null,
  listPage: 0,
  listCursor: null,
  listReading: false,
};

function loadList(connection: EngineConnection): ListState | null {
  if (!connection.listId) return null;
  if (connection.listReading)
    return { phase: "reading", id: connection.listId };
  return {
    phase: "listing",
    id: connection.listId,
    page: connection.listPage,
    cursor: connection.listCursor,
  };
}

// Parked ids with the newest version, and the time before which the daily list
// leaves the item alone: 1, 2, 4, 8, then 16 days after the 1st to 5th refusal.
async function parkedVersions(connectionId: string) {
  const rows = await prisma.engineOutbox.findMany({
    where: { connectionId, parkedCode: { not: null } },
    select: { parkedItems: true, tries: true, createdAt: true },
  });
  const parked = new Map<string, { version: number; waitUntil: number }>();
  for (const row of rows) {
    const days = 2 ** Math.min(Math.max(row.tries, 1) - 1, 4);
    const waitUntil = row.createdAt.getTime() + days * DAY_MS;
    for (const [id, version] of (row.parkedItems ?? []) as [string, number][]) {
      const known = parked.get(id);
      if (!known || version > known.version)
        parked.set(id, { version, waitUntil });
    }
  }
  return parked;
}

// A parked version waits; a newer one is tried at once.
function alreadyParked(
  parked: { version: number; waitUntil: number } | undefined,
  listed: bigint,
  now: Date,
) {
  return (
    parked !== undefined &&
    parked.version >= listed &&
    now.getTime() < parked.waitUntil
  );
}
