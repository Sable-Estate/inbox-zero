import prisma from "@/utils/prisma";
import { openProject } from "@/utils/projects/read";

const select = { id: true, title: true, madeAt: true, appName: true } as const;

// The reader's own saved outputs that are based on something they added to this
// project. Nobody else's: sharing outputs with members is not part of this.
export async function listProjectOutputs(userId: string, projectId: string) {
  const { person } = await openProject(userId, projectId);
  const added = await prisma.projectItem.findMany({
    where: { projectId, personId: person.personId, hiddenAt: null },
    select: { itemId: true, kind: true },
  });
  const messageIds = added
    .filter((i) => i.kind === "email")
    .map((i) => i.itemId.split("/file/")[0]);
  const providerFileIds = added
    .filter((i) => i.kind === "file")
    .map((i) => i.itemId);
  const files = providerFileIds.length
    ? await prisma.storageFile.findMany({
        where: { fileId: { in: providerFileIds }, emailAccount: { userId } },
        select: { id: true },
      })
    : [];

  const found = await Promise.all([
    messageIds.length
      ? prisma.savedOutput.findMany({
          where: {
            userId,
            deletedAt: null,
            sources: {
              some: { kind: "EMAIL", messageId: { in: messageIds } },
            },
          },
          take: 200,
          select,
        })
      : [],
    files.length
      ? prisma.savedOutput.findMany({
          where: {
            userId,
            deletedAt: null,
            sources: {
              some: { kind: "FILE", fileId: { in: files.map((f) => f.id) } },
            },
          },
          take: 200,
          select,
        })
      : [],
  ]);
  const byId = new Map(found.flat().map((o) => [o.id, o]));
  return [...byId.values()]
    .sort((a, b) => b.madeAt.getTime() - a.madeAt.getTime())
    .map((o) => ({
      id: o.id,
      title: o.title,
      madeAt: o.madeAt.toISOString(),
      appName: o.appName,
    }));
}
