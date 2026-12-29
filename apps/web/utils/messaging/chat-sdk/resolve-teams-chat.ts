import prisma from "@/utils/prisma";

export async function resolveTeamsChat({
  teamsThreadId,
  threadId,
  emailAccountId,
}: {
  teamsThreadId: string;
  threadId: string;
  emailAccountId: string;
}) {
  const current = await prisma.chat.findUnique({
    where: { teamsThreadId },
    select: { id: true, emailAccountId: true },
  });
  if (current) return current;

  const legacy = await prisma.chat.findFirst({
    where: {
      id: `teams-${threadId.replaceAll(":", "-")}`,
      emailAccountId,
      teamsThreadId: null,
    },
    select: { id: true },
  });
  if (!legacy) return null;

  return prisma.chat.update({
    where: { id: legacy.id },
    data: { teamsThreadId },
    select: { id: true, emailAccountId: true },
  });
}
