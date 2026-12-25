import { createScopedLogger } from "@/utils/logger";
import prisma from "@/utils/prisma";
import type { ResolvedOutputSource } from "./types";

const logger = createScopedLogger("outputs");

/**
 * Saves (or re-saves) an output. requestKey is unique per user, so saving
 * the same answer twice — even at the same moment, since this relies on the
 * database's own unique constraint rather than an app-level check first —
 * is one row: a first save creates it, a later one with the same key
 * refreshes its content, clears deletedAt, and replaces its sources.
 */
export async function saveOutput({
  userId,
  requestKey,
  title,
  text,
  appName,
  madeAt,
  sources,
}: {
  userId: string;
  requestKey: string;
  title: string;
  text: string;
  appName: string | null;
  madeAt: Date;
  sources: ResolvedOutputSource[];
}) {
  const sourceRows = sources.map((source, order) => ({ ...source, order }));

  const output = await prisma.savedOutput.upsert({
    where: { userId_requestKey: { userId, requestKey } },
    create: {
      userId,
      requestKey,
      title,
      text,
      appName,
      madeAt,
      sources: { create: sourceRows },
    },
    update: {
      title,
      text,
      appName,
      madeAt,
      deletedAt: null,
      sources: { deleteMany: {}, create: sourceRows },
    },
    select: { id: true },
  });

  logger.info("Saved output", {
    userId,
    outputId: output.id,
    sourceCount: sources.length,
  });

  return output;
}
