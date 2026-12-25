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
  const outputs = await prisma.savedOutput.findMany({
    where: { userId, deletedAt: null },
    orderBy: [{ madeAt: "desc" }, { id: "desc" }],
    take: PAGE_SIZE + 1,
    ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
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

  return {
    outputs: page.map((output) => ({
      id: output.id,
      title: output.title,
      appName: output.appName,
      madeAt: output.madeAt,
      sourceCount: output._count.sources,
    })),
    nextCursor: hasMore ? page[page.length - 1].id : null,
  };
}
