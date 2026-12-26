import prisma from "@/utils/prisma";

// Mail that a person is adding to a project is read whatever its age, so the
// reader's twelve-month limit does not drop it.
export async function messagesWantedByProjects(
  connectionId: string,
  messageIds: string[],
) {
  if (messageIds.length === 0) return new Set<string>();
  const rows = await prisma.projectItem.findMany({
    where: {
      connectionId,
      itemId: { in: messageIds },
      hiddenAt: null,
      state: { in: ["waiting", "shared", "stored"] },
    },
    select: { itemId: true },
  });
  return new Set(rows.map((r) => r.itemId));
}
