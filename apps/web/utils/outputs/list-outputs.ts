import { SafeError } from "@/utils/error";
import prisma from "@/utils/prisma";

const PAGE_SIZE = 50;

/**
 * This person's own saved outputs, newest first — the same list from every
 * one of their mailboxes, since an output belongs to the person, not a
 * mailbox.
 */
export async function listSavedOutputs({
  userId,
  cursor,
}: {
  userId: string;
  cursor?: string;
}) {
  const after = cursor ? parseCursor(cursor) : null;
  const outputs = await prisma.savedOutput.findMany({
    where: {
      userId,
      deletedAt: null,
      ...(after && {
        OR: [
          { madeAt: { lt: after.madeAt } },
          { madeAt: after.madeAt, id: { lt: after.id } },
        ],
      }),
    },
    orderBy: [{ madeAt: "desc" }, { id: "desc" }],
    take: PAGE_SIZE + 1,
    select: {
      id: true,
      title: true,
      appName: true,
      madeAt: true,
      _count: { select: { sources: true } },
    },
  });

  const hasMore = outputs.length > PAGE_SIZE;
  const page = hasMore ? outputs.slice(0, PAGE_SIZE) : outputs;
  const last = page.at(-1);

  return {
    outputs: page.map((output) => ({
      id: output.id,
      title: output.title,
      appName: output.appName,
      madeAt: output.madeAt,
      sourceCount: output._count.sources,
    })),
    nextCursor: hasMore && last ? formatCursor(last) : null,
  };
}

type Position = { madeAt: Date; id: string };

// A place in the list rather than a row, so it still holds once that row is
// deleted.
function formatCursor({ madeAt, id }: Position) {
  return `${madeAt.toISOString()}_${id}`;
}

function parseCursor(cursor: string): Position {
  const separator = cursor.indexOf("_");
  const madeAt = new Date(cursor.slice(0, separator));
  const id = cursor.slice(separator + 1);
  if (separator < 1 || !id || Number.isNaN(madeAt.getTime()))
    throw new SafeError("This page can't be found.");
  return { madeAt, id };
}
