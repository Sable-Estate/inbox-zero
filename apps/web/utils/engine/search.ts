import prisma from "@/utils/prisma";
import { EngineHttpError, search } from "@/utils/engine/client";
import { requireEngineConfig } from "@/utils/engine/config";
import { liveSourcesSql } from "@/utils/engine/identity";
import { runLane } from "@/utils/engine/outbox";
import {
  FILE_SOURCES,
  fileConnectionKey,
} from "@/utils/engine/store-feeds/files";
import { teamSpaceAccessWhere } from "@/utils/storage-ledger/space-access";
import type {
  EngineSource,
  SearchRequest,
  SearchResult,
} from "@/utils/engine/types";

// Searches as one person. A removal that is waiting is sent first. Results of
// a link that no longer exists on our side are left out at once; the counts
// are only given when the engine cannot still be counting such a link.
export async function searchEngine(
  userId: string,
  request: SearchRequest,
  options?: { signal?: AbortSignal },
): Promise<SearchResult> {
  requireEngineConfig();
  const person = await prisma.enginePerson.findFirst({
    where: { userId, retiredAt: null },
  });
  if (!person) return emptyResult();

  const removalWaiting = await sendWaitingRemovals(person.id);
  const response = await search(
    { personId: person.id, orgId: person.orgId },
    request,
    { signal: options?.signal },
  ).catch((error) => {
    // Nothing was sent for this person yet, so the engine does not know them.
    if (error instanceof EngineHttpError && error.code === "person_forbidden") {
      return null;
    }
    throw error;
  });
  if (!response) return emptyResult();
  const { existing, connectionIds, sources, keptItems, droppedFile } =
    await keepLiveItems(userId, person.id, response.items);

  // A link that is gone on our side but not yet retired counts as waiting too.
  const unretired = await prisma.engineConnection.findMany({
    where: { personId: person.id, retiredAt: null },
    select: { id: true },
  });
  const countsRight =
    !removalWaiting &&
    !droppedFile &&
    unretired.every((c) => connectionIds.has(c.id));

  return {
    ...response,
    items: keptItems,
    groups: countsRight
      ? response.groups.filter((g) => sources.has(g.source))
      : null,
    connections: existing,
  };
}

// The person's links that still exist on our side, with the row each opens in.
export async function liveConnections(userId: string, personId: string) {
  return prisma.$queryRaw<
    { id: string; source: EngineSource; sourceRowId: string }[]
  >`
    SELECT c.id, c.source, c."sourceRowId" FROM "EngineConnection" c
    WHERE c."personId" = ${personId} AND c."retiredAt" IS NULL
      AND EXISTS (
        SELECT 1 FROM (${liveSourcesSql()}) l
        WHERE l.source = c.source AND l.row_id = c."sourceRowId"
          AND l.account_hash = c."accountHash" AND l.user_id = ${userId})`;
}

// The one step that decides which rows the engine named are still the
// person's to see: a row of a link that no longer exists on our side goes, and
// so does a stored file without a live, allowed row behind it. A colleague's
// copy has no connection of the person's and goes too.
export async function keepLiveItems<
  T extends {
    item_id: string;
    kind: string;
    source: EngineSource;
    connection_id: string;
  },
>(userId: string, personId: string, items: T[]) {
  const existing = await liveConnections(userId, personId);
  const connectionIds = new Set(existing.map((c) => c.id));
  const sources = new Set(existing.map((c) => c.source));
  const rowIdByConnection = new Map(existing.map((c) => [c.id, c.sourceRowId]));

  // A file item is kept only while a live, allowed StorageFile row stands behind
  // it; a team-space file whose member was taken off the team goes at once.
  // Attachments of mail are file items too, but no StorageFile row stands behind them.
  const isStoredFile = (i: { kind: string; source: EngineSource }) =>
    i.kind === "file" && FILE_SOURCES.some((source) => source === i.source);
  const fileItems = items.filter(isStoredFile);
  const allowedFiles = await liveFileKeys({
    userId,
    fileItems,
    rowIdByConnection,
  });
  const keptItems = items.filter((i) => {
    if (!connectionIds.has(i.connection_id)) return false;
    if (!isStoredFile(i)) return true;
    const rowId = rowIdByConnection.get(i.connection_id);
    return (
      rowId !== undefined &&
      allowedFiles.has(`${fileConnectionKey(i.source, rowId)}:${i.item_id}`)
    );
  });
  const droppedFile = fileItems.some(
    (i) => connectionIds.has(i.connection_id) && !keptItems.includes(i),
  );
  return { existing, connectionIds, sources, keptItems, droppedFile };
}

async function liveFileKeys({
  userId,
  fileItems,
  rowIdByConnection,
}: {
  userId: string;
  fileItems: { item_id: string; connection_id: string; source: EngineSource }[];
  rowIdByConnection: Map<string, string>;
}) {
  const pairs = fileItems.flatMap((i) => {
    const rowId = rowIdByConnection.get(i.connection_id);
    return rowId === undefined
      ? []
      : [
          {
            connectionKey: fileConnectionKey(i.source, rowId),
            fileId: i.item_id,
          },
        ];
  });
  if (!pairs.length) return new Set<string>();
  const rows = await prisma.storageFile.findMany({
    where: {
      deletedAt: null,
      emailAccount: { userId },
      OR: pairs,
      AND: [await teamSpaceAccessWhere({ userId })],
    },
    select: { connectionKey: true, fileId: true },
  });
  return new Set(rows.map((r) => `${r.connectionKey}:${r.fileId}`));
}

// true: a removal of this person's links is still waiting after trying.
async function sendWaitingRemovals(personId: string) {
  const where = { personId, kind: "remove_connection" };
  const waiting = await prisma.engineOutbox.findMany({
    where: { ...where, parkedCode: null },
    select: { connectionId: true },
  });
  for (const { connectionId } of waiting) {
    if (!connectionId) continue;
    await runLane(connectionId).catch(() => null);
  }
  return (await prisma.engineOutbox.count({ where })) > 0;
}

function emptyResult(): SearchResult {
  return {
    groups: [],
    items: [],
    next_cursor: null,
    indexed_through: {},
    live_sources: [],
    connections: [],
  };
}
