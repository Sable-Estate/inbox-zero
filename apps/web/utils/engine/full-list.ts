import { randomUUID } from "node:crypto";
import prisma from "@/utils/prisma";
import { createScopedLogger } from "@/utils/logger";
import { EngineHttpError, ingest, reconcile } from "@/utils/engine/client";
import { getEngineFeed, type FeedConnection } from "@/utils/engine/feed";
import { enqueueEngineItems } from "@/utils/engine/outbox";
import type { EngineSource } from "@/utils/engine/types";

const logger = createScopedLogger("engine-full-list");

const DAY_MS = 24 * 60 * 60 * 1000;
const RETRY_MS = 60 * 60 * 1000;
const MAX_RESTARTS = 3;
const READ_CHUNK = 100;

class RestartRun extends Error {}

// Sends the engine the id and version of everything the feed has, then sends
// again what the engine says is missing or stale. A list that breaks off is
// abandoned and started again later, never finished half.
export async function runFullList(connectionId: string, now = new Date()) {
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

  let introduced = false;
  try {
    const wanted = await collectWanted();
    for (let i = 0; i < wanted.length; i += READ_CHUNK) {
      const items = await feed.readItems(
        feedConnection,
        wanted.slice(i, i + READ_CHUNK),
      );
      await enqueueEngineItems({
        source: feedConnection.source,
        sourceRowId: feedConnection.sourceRowId,
        items,
        now,
      });
    }
  } catch (error) {
    // Only a code is logged; titles and addresses never are.
    logger.error("Full list abandoned", {
      code: error instanceof EngineHttpError ? error.code : "feed_failed",
      status: error instanceof EngineHttpError ? error.status : undefined,
    });
    await prisma.engineConnection.updateMany({
      where: { id: connectionId },
      data: { nextFullListAt: new Date(now.getTime() + RETRY_MS) },
    });
    return { done: false };
  }

  await prisma.engineConnection.updateMany({
    where: { id: connectionId },
    data: {
      lastFullListAt: now,
      nextFullListAt: new Date(now.getTime() + DAY_MS),
    },
  });
  return { done: true };

  async function collectWanted() {
    for (let attempt = 0; attempt <= MAX_RESTARTS; attempt++) {
      try {
        return await listOnce();
      } catch (error) {
        if (!(error instanceof RestartRun)) throw error;
      }
    }
    throw new EngineHttpError(409, "reconcile_restart");
  }

  // The engine learns a connection from its first batch; an empty one does.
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

  async function listOnce() {
    const reconcileId = randomUUID();
    const wanted = new Set<string>();
    let cursor: string | null = null;
    for (let page = 0; ; page++) {
      const { items, nextCursor } = await feed!.listItems(
        feedConnection,
        cursor,
      );
      const final = nextCursor === null;
      const answer = await reconcile(subject, {
        connection_id: connectionId,
        epoch: connection!.epoch,
        reconcile_id: reconcileId,
        page,
        final,
        items: items.map((i) => ({ item_id: i.itemId, version: i.version })),
      }).catch((error) => {
        if (
          error instanceof EngineHttpError &&
          error.code === "reconcile_restart"
        ) {
          throw new RestartRun();
        }
        if (
          error instanceof EngineHttpError &&
          error.code === "connection_unavailable" &&
          !introduced
        ) {
          introduced = true;
          return introduce().then(() => {
            throw new RestartRun();
          });
        }
        throw error;
      });
      for (const id of [...answer.missing, ...answer.stale]) wanted.add(id);
      if (final) return [...wanted];
      cursor = nextCursor;
    }
  }
}
