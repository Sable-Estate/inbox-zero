import prisma from "@/utils/prisma";
import { checkSourceAvailability } from "./source-availability";

/**
 * One output and its sources, for the owning person only — another
 * person's output id answers like an unknown one (null). A source that is no
 * longer available tells only its kind.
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
          messageId: true,
          threadId: true,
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
    sources: output.sources.map((source) =>
      availability.get(source.id)
        ? { ...source, available: true as const }
        : { kind: source.kind, available: false as const },
    ),
  };
}
