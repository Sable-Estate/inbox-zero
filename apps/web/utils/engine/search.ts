import prisma from "@/utils/prisma";
import { EngineHttpError, search } from "@/utils/engine/client";
import { requireEngineConfig } from "@/utils/engine/config";
import { LIVE_SOURCES_SQL } from "@/utils/engine/identity";
import type { SearchRequest, SearchResponse } from "@/utils/engine/types";

// Searches as one person. Results of a link that no longer exists on our side
// are left out at once, before the engine has finished removing them.
export async function searchEngine(
  userId: string,
  request: SearchRequest,
): Promise<SearchResponse> {
  requireEngineConfig();
  const person = await prisma.enginePerson.findFirst({
    where: { userId, retiredAt: null },
  });
  if (!person) return emptyResult();

  const response = await search(
    { personId: person.id, orgId: person.orgId },
    request,
  ).catch((error) => {
    // Nothing was sent for this person yet, so the engine does not know them.
    if (error instanceof EngineHttpError && error.code === "person_forbidden") {
      return null;
    }
    throw error;
  });
  if (!response) return emptyResult();
  const existing = await prisma.$queryRaw<{ id: string; source: string }[]>`
    SELECT c.id, c.source FROM "EngineConnection" c
    WHERE c."personId" = ${person.id} AND c."retiredAt" IS NULL
      AND EXISTS (
        SELECT 1 FROM (${LIVE_SOURCES_SQL}) l
        WHERE l.source = c.source AND l.row_id = c."sourceRowId"
          AND l.account_hash = c."accountHash" AND l.user_id = ${userId})`;
  const connectionIds = new Set(existing.map((c) => c.id));
  const sources = new Set(existing.map((c) => c.source));

  return {
    ...response,
    items: response.items.filter((i) => connectionIds.has(i.connection_id)),
    groups: response.groups.filter((g) => sources.has(g.source)),
  };
}

function emptyResult(): SearchResponse {
  return {
    groups: [],
    items: [],
    next_cursor: null,
    indexed_through: {},
    live_sources: [],
  };
}
