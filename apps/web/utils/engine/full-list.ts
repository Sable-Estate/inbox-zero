import { randomUUID } from "node:crypto";
import { Prisma, type EngineConnection } from "@/generated/prisma/client";
import prisma from "@/utils/prisma";
import { createScopedLogger } from "@/utils/logger";
import { EngineHttpError, ingest, reconcile } from "@/utils/engine/client";
import { getEngineFeed, type FeedConnection } from "@/utils/engine/feed";
import {
  enqueueEngineItems,
  renewLane,
  type Lease,
} from "@/utils/engine/outbox";
import type { RunClock } from "@/utils/engine/run-clock";
import type { EngineSource } from "@/utils/engine/types";

const logger = createScopedLogger("engine-full-list");

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const HOLD_MS = 10 * 60 * 1000;
const LISTS_BEFORE_LONG_HOLD = 3;
const READ_CHUNK = 100;
const RESTART_CODES = new Set(["reconcile_restart", "page_out_of_order"]);

// [item id, version it was listed with]; null when the engine named an item
// from a page we no longer have.
type Wanted = Map<string, number | null>;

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
  if (!connection || !person || !feed) return { done: false };

  const feedConnection: FeedConnection = {
    connectionId,
    personId: person.id,
    userId: person.userId,
    source: connection.source as EngineSource,
    sourceRowId: connection.sourceRowId,
  };
  const subject = { personId: person.id, orgId: person.orgId };

  const saved = loadList(connection);
  const state: ListState = saved ?? {
    phase: "listing",
    id: randomUUID(),
    page: 0,
    cursor: null,
  };
  const wanted: Wanted = new Map(saved ? readWanted(connection) : []);
  const startedAt = saved
    ? (connection.listStartedAt ?? clock.now())
    : clock.now();
  let introduced = false;

  let complete = false;
  try {
    const ended = state.phase === "reading" || (await listPages(state));
    complete = ended && (await readWantedItems());
  } catch (error) {
    if (error instanceof LeaseLost) return { done: false };
    if (error instanceof RestartList) return await startOver();
    // Only a code is logged; titles and addresses never are.
    logger.error("Full list paused", {
      code: error instanceof EngineHttpError ? error.code : "feed_failed",
      status: error instanceof EngineHttpError ? error.status : undefined,
    });
    await save({ nextFullListAt: new Date(clock.now().getTime() + HOUR_MS) });
    return { done: false };
  }
  if (!complete) return { done: false }; // out of time; the next run goes on

  await save({
    ...clearedList,
    listFailed: 0,
    holdUntil: null,
    lastFullListAt: clock.now(),
    nextFullListAt: new Date(clock.now().getTime() + DAY_MS),
  });
  return { done: true };

  // true: the engine has the last page.
  async function listPages(listing: Extract<ListState, { phase: "listing" }>) {
    for (;;) {
      if (clock.expired()) return false;
      if (!(await renewLane(lease, clock.now()))) throw new LeaseLost();
      const { items, nextCursor } = await feed!.listItems(
        feedConnection,
        listing.cursor,
      );
      const final = nextCursor === null;
      const answer = await reconcilePage(listing, final, items);
      const versions = new Map(items.map((i) => [i.itemId, i.version]));
      for (const id of [...answer.missing, ...answer.stale]) {
        if (!wanted.has(id)) wanted.set(id, versions.get(id) ?? null);
      }
      if (final) {
        await save({
          listId: listing.id,
          listReading: true,
          listWanted: wantedJson(),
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
        listWanted: wantedJson(),
        listReading: false,
        listStartedAt: startedAt,
        holdUntil: new Date(clock.now().getTime() + holdMs()),
        nextFullListAt: clock.now(),
      });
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
      if (error.code !== "connection_unavailable" || introduced) throw error;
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
  async function readWantedItems() {
    const parked = await parkedVersions(connectionId);
    for (const [id, version] of wanted) {
      if (alreadyParked(parked.get(id), version)) wanted.delete(id);
    }
    const ids = [...wanted.keys()];
    while (ids.length > 0) {
      if (clock.expired()) {
        await save({ listWanted: wantedJson() });
        return false;
      }
      if (!(await renewLane(lease, clock.now()))) throw new LeaseLost();
      const chunk = ids.splice(0, READ_CHUNK);
      const items = await feed!.readItems(feedConnection, chunk);
      await enqueueEngineItems({
        source: feedConnection.source,
        sourceRowId: feedConnection.sourceRowId,
        items,
        now: clock.now(),
      });
      for (const id of chunk) wanted.delete(id);
    }
    return true;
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
    return { done: false };
  }

  function holdMs() {
    return connection!.listFailed >= LISTS_BEFORE_LONG_HOLD ? HOUR_MS : HOLD_MS;
  }

  function wantedJson() {
    return [...wanted];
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
  listWanted: Prisma.DbNull,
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

function readWanted(connection: EngineConnection) {
  return (connection.listWanted ?? []) as [string, number | null][];
}

async function parkedVersions(connectionId: string) {
  const rows = await prisma.engineOutbox.findMany({
    where: { connectionId, parkedCode: { not: null } },
    select: { parkedItems: true },
  });
  const versions = new Map<string, number>();
  for (const row of rows) {
    for (const [id, version] of (row.parkedItems ?? []) as [string, number][]) {
      versions.set(id, Math.max(version, versions.get(id) ?? version));
    }
  }
  return versions;
}

// A parked version is not queued again; a newer one is tried once.
function alreadyParked(parked: number | undefined, listed: number | null) {
  return parked !== undefined && (listed === null || parked >= listed);
}
