import prisma from "@/utils/prisma";

/** Soft-deletes at once; the row is kept so Undo/restore works. */
export async function deleteSavedOutput({
  userId,
  outputId,
}: {
  userId: string;
  outputId: string;
}): Promise<boolean> {
  const result = await prisma.savedOutput.updateMany({
    where: { id: outputId, userId, deletedAt: null },
    data: { deletedAt: new Date() },
  });
  return result.count > 0;
}

/** Undo for a delete still inside its toast window. */
export async function restoreSavedOutput({
  userId,
  outputId,
}: {
  userId: string;
  outputId: string;
}): Promise<boolean> {
  const result = await prisma.savedOutput.updateMany({
    where: { id: outputId, userId, deletedAt: { not: null } },
    data: { deletedAt: null },
  });
  return result.count > 0;
}
