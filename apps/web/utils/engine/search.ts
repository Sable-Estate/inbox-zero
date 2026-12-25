import prisma from "@/utils/prisma";
import { EngineHttpError, search } from "@/utils/engine/client";
import { requireEngineConfig } from "@/utils/engine/config";
import { LIVE_SOURCES_SQL } from "@/utils/engine/identity";
import { runLane } from "@/utils/engine/outbox";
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
  const existing = await prisma.$queryRaw<
    { id: string; source: EngineSource; sourceRowId: string }[]
  >`
    SELECT c.id, c.source, c."sourceRowId" FROM "EngineConnection" c
    WHERE c."personId" = ${person.id} AND c."retiredAt" IS NULL
      AND EXISTS (
        SELECT 1 FROM (${LIVE_SOURCES_SQL}) l
        WHERE l.source = c.source AND l.row_id = c."sourceRowId"
          AND l.account_hash = c."accountHash" AND l.user_id = ${userId})`;
  const connectionIds = new Set(existing.map((c) => c.id));
  const sources = new Set(existing.map((c) => c.source));
  // A link that is gone on our side but not yet retired counts as waiting too.
  const unretired = await prisma.engineConnection.findMany({
    where: { personId: person.id, retiredAt: null },
    select: { id: true },
  });
  const countsRight =
    !removalWaiting && unretired.every((c) => connectionIds.has(c.id));

  return {
    ...response,
    items: response.items.filter((i) => connectionIds.has(i.connection_id)),
    groups: countsRight
      ? response.groups.filter((g) => sources.has(g.source))
      : null,
    connections: existing,
  };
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
