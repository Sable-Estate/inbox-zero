import prisma from "@/utils/prisma";
import { createScopedLogger } from "@/utils/logger";
import { getEngineConfig } from "@/utils/engine/config";
import { liveSourcesSql } from "@/utils/engine/identity";
import { createRunClock, type RunClock } from "@/utils/engine/run-clock";
import { CHAT_SOURCES } from "@/utils/engine/store-feeds/chats";
import { runStoreFeed } from "@/utils/engine/store-feeds/compare";
import { FILE_SOURCES } from "@/utils/engine/store-feeds/files";
import type { EngineSource } from "@/utils/engine/types";
import { isStorageProviderEnabled } from "@/utils/storage/oauth";

const logger = createScopedLogger("engine-store-feeds");
const RUN_BUDGET_MS = 60_000;
const FIND_LIMIT = 100;

export async function runStoreFeeds(
  start = new Date(),
  clock: RunClock = createRunClock(start, undefined, RUN_BUDGET_MS),
) {
  if (!getEngineConfig()) return { engine: "off" as const };

  // Switched-off providers are left out before the limit, so they cannot take
  // the place of a connection that would send.
  const sources = FILE_SOURCES.filter(
    (source) =>
      (source !== "dropbox" && source !== "box") ||
      isStorageProviderEnabled(source),
  );
  const connections = await prisma.$queryRaw<
    { source: EngineSource; row_id: string }[]
  >`
    SELECT source, row_id FROM (${liveSourcesSql()}) live
    WHERE source = ANY(${[...sources, ...CHAT_SOURCES]}::text[])
    ORDER BY random()
    LIMIT ${FIND_LIMIT}`;

  let completed = 0;
  for (const connection of connections) {
    if (clock.expired()) break;
    try {
      await runStoreFeed(connection.source, connection.row_id, clock);
      completed++;
    } catch (error) {
      logger.error("Store feed failed", {
        source: connection.source,
        error: error instanceof Error ? error.name : "error",
      });
    }
  }
  return { engine: "on" as const, connections: completed };
}
