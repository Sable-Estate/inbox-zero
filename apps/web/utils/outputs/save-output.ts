import { createScopedLogger } from "@/utils/logger";
import prisma from "@/utils/prisma";
import { isDuplicateError } from "@/utils/prisma-helpers";
import type { ResolvedOutputSource } from "./types";

const logger = createScopedLogger("outputs");

/**
 * Saves (or re-saves) an output. requestKey is unique per user, so saving
 * the same answer twice — even at the same moment — is one row: a first
 * save creates it, a later one with the same key refreshes its content,
 * clears deletedAt, and replaces its sources.
 *
 * The nested `sources` writes keep Prisma from turning this into a single
 * atomic `INSERT ... ON CONFLICT`, so two concurrent saves can both race
 * past the create branch; the loser's create then hits the unique
 * constraint instead of quietly losing the row. Falling back to an update
 * in that case still leaves exactly one row, with one of the two calls'
 * content — not a lost write.
 */
export async function saveOutput({
  userId,
  requestKey,
  title,
  text,
  appName,
  madeAt,
  sources,
  restore = true,
}: {
  userId: string;
  requestKey: string;
  title: string;
  text: string;
  appName: string | null;
  madeAt: Date;
  sources: ResolvedOutputSource[];
  // False for a save that repeats itself, so a deleted output stays deleted.
  restore?: boolean;
}) {
  const sourceRows = sources.map((source, order) => ({ ...source, order }));

  let output: { id: string };
  try {
    output = await prisma.savedOutput.upsert({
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
        ...(restore && { deletedAt: null }),
        sources: { deleteMany: {}, create: sourceRows },
      },
      select: { id: true },
    });
  } catch (error) {
    if (!isDuplicateError(error, "requestKey")) throw error;
    output = await prisma.savedOutput.update({
      where: { userId_requestKey: { userId, requestKey } },
      data: {
        title,
        text,
        appName,
        madeAt,
        ...(restore && { deletedAt: null }),
        sources: { deleteMany: {}, create: sourceRows },
      },
      select: { id: true },
    });
  }

  logger.info("Saved output", {
    userId,
    outputId: output.id,
    sourceCount: sources.length,
  });

  return output;
}
