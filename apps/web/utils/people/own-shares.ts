import { Prisma } from "@/generated/prisma/client";
import prisma from "@/utils/prisma";
import { createScopedLogger } from "@/utils/logger";

const logger = createScopedLogger("people");

type Pair = { connection_id: string; item_id: string };

// What the reader put into projects themselves, whichever link of theirs it
// was put through, retired or not: a link made anew has a new id, so a copy
// and its original no longer share a connection id.
export type OwnShares = {
  // A copy's key (connection|item) to the key of its original (see originalRef).
  originalOf: Map<string, string>;
  // An original's ref to the keys of the reader's copies of it.
  copiesOf: Map<string, string[]>;
};

export function emptyOwnShares(): OwnShares {
  return { originalOf: new Map(), copiesOf: new Map() };
}

export const originalRef = (item: { source: string; item_id: string }) =>
  `own:${item.source}|${item.item_id}`;

// One query for the copies and the originals of a page. A failed look-up
// leaves everything standing as it is: a row twice is better than a row gone.
export async function ownShares(
  userId: string,
  {
    copies,
    originals,
  }: {
    copies: Pair[];
    originals: { source: string; item_id: string }[];
  },
): Promise<OwnShares> {
  const own = emptyOwnShares();
  if (!copies.length && !originals.length) return own;
  const either = [
    ...(copies.length
      ? [
          Prisma.sql`(pi."connectionId", pi."itemId") IN (${Prisma.join(
            copies.map((c) => Prisma.sql`(${c.connection_id}, ${c.item_id})`),
          )})`,
        ]
      : []),
    ...(originals.length
      ? [
          Prisma.sql`(pi.source, pi."itemId") IN (${Prisma.join(
            originals.map((o) => Prisma.sql`(${o.source}, ${o.item_id})`),
          )})`,
        ]
      : []),
  ];
  try {
    const rows = await prisma.$queryRaw<
      { connectionId: string; itemId: string; source: string }[]
    >`
      SELECT DISTINCT pi."connectionId", pi."itemId", pi.source
      FROM "ProjectItem" pi JOIN "EnginePerson" ep ON ep.id = pi."personId"
      WHERE ep."userId" = ${userId} AND pi."hiddenAt" IS NULL
        AND (${Prisma.join(either, " OR ")})`;
    for (const row of rows) {
      const copy = `${row.connectionId}|${row.itemId}`;
      const original = originalRef({ source: row.source, item_id: row.itemId });
      own.originalOf.set(copy, original);
      own.copiesOf.set(original, [...(own.copiesOf.get(original) ?? []), copy]);
    }
  } catch (error) {
    logger.warn("Look-up of own shares failed", { error });
  }
  return own;
}
