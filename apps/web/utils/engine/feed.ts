import type { EngineItem, EngineSource } from "@/utils/engine/types";

export type FeedConnection = {
  connectionId: string;
  personId: string;
  userId: string;
  source: EngineSource;
  sourceRowId: string;
};

// What a reader of one kind of source offers the engine link. Readers plug in
// with registerEngineFeed; the link works with whichever are registered.
export type EngineFeed = {
  // One page of every item id with its current version.
  listItems(
    connection: FeedConnection,
    cursor: string | null,
  ): Promise<{
    items: { itemId: string; version: number }[];
    nextCursor: string | null;
  }>;
  readItems(
    connection: FeedConnection,
    itemIds: string[],
  ): Promise<EngineItem[]>;
};

const feeds = new Map<EngineSource, EngineFeed>();

export function registerEngineFeed(source: EngineSource, feed: EngineFeed) {
  feeds.set(source, feed);
}

export function unregisterEngineFeed(source: EngineSource) {
  feeds.delete(source);
}

export function getEngineFeed(source: EngineSource) {
  return feeds.get(source);
}

export function registeredFeedSources() {
  return [...feeds.keys()];
}
