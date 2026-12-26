import prisma from "@/utils/prisma";
import type { EngineFeed } from "@/utils/engine/feed";
import { fileItemId } from "@/utils/engine/mail/gmail-map";

const LIST_PAGE = 500;

// The daily list comes from our own table: no Gmail request. Its cursor holds
// the time of the first page; versions after it are still in the outbox.
export const mailFeed: EngineFeed = {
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
    const items = rows.flatMap((row) => {
      const version = Number(row.version);
      return [
        { itemId: row.messageId, version },
        ...Array.from({ length: row.files }, (_, i) => ({
          itemId: fileItemId(row.messageId, i + 1),
          version,
        })),
      ];
    });
    const last = rows.at(-1);
    return {
      items,
      nextCursor:
        rows.length === LIST_PAGE && last
          ? encode({ at: place.at, after: last.messageId })
          : null,
    };
  },

  // The reader sends them; nothing is read here.
  async readItems(connection, itemIds) {
    const where = {
      connectionId: connection.connectionId,
      messageId: {
        in: [...new Set(itemIds.map((id) => id.split("/file/")[0]))],
      },
    };
    await prisma.engineMailItem.updateMany({
      where,
      data: { mark: null, tries: 0, nextTryAt: null },
    });
    await prisma.engineMailItem.updateMany({
      where: { ...where, due: 0 },
      data: { due: 1 },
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
