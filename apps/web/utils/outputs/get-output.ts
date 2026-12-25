import prisma from "@/utils/prisma";
import { checkSourceAvailability } from "./source-availability";

/**
 * One output and its sources, for the owning person only — another
 * person's output id answers like an unknown one (null).
 */
export async function getSavedOutput({
  userId,
  outputId,
}: {
  userId: string;
  outputId: string;
}) {
  const output = await prisma.savedOutput.findFirst({
    where: { id: outputId, userId, deletedAt: null },
    select: {
      id: true,
      title: true,
      text: true,
      appName: true,
      madeAt: true,
      sources: {
        orderBy: { order: "asc" },
        select: {
          id: true,
          kind: true,
          emailAccountId: true,
          conversationId: true,
          fileId: true,
          title: true,
          link: true,
        },
      },
    },
  });
  if (!output) return null;

  const availability = await checkSourceAvailability({
    userId,
    sources: output.sources,
  });

  return {
    id: output.id,
    title: output.title,
    text: output.text,
    appName: output.appName,
    madeAt: output.madeAt,
    sources: output.sources.map((source) => ({
      id: source.id,
      kind: source.kind,
      title: source.title,
      link: source.link,
      available: availability.get(source.id) ?? false,
    })),
  };
}
