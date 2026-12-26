import prisma from "@/utils/prisma";
import type { EngineFeed } from "@/utils/engine/feed";

const LIST_PAGE = 500;

// The daily list comes from our own table: no provider request. Its cursor holds
// the time of the first page; versions after it are still in the outbox.
export const calendarFeed: EngineFeed = {
  async listItems(connection, cursor) {
    const place = cursor ? decode(cursor) : { at: Date.now(), after: "" };
    const rows = await prisma.engineMailItem.findMany({
      where: {
        connectionId: connection.connectionId,
        version: { not: null, lte: place.at },
        messageId: { gt: place.after },
      },
      orderBy: { messageId: "asc" },
      take: LIST_PAGE,
    });
    const items = rows.map((row) => ({
      itemId: row.messageId,
      version: Number(row.version),
    }));
    const last = rows.at(-1);
    return {
      items,
      nextCursor:
        rows.length === LIST_PAGE && last
          ? encode({ at: place.at, after: last.messageId })
          : null,
    };
  },

  // Emptying the mark makes the next pass send the item again.
  async readItems(connection, itemIds) {
    await prisma.engineMailItem.updateMany({
      where: {
        connectionId: connection.connectionId,
        messageId: { in: [...new Set(itemIds)] },
      },
      data: { mark: null },
    });
    return [];
  },
};

function encode(place: { at: number; after: string }) {
  return Buffer.from(JSON.stringify(place)).toString("base64url");
}

function decode(cursor: string): { at: number; after: string } {
  return JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
}
