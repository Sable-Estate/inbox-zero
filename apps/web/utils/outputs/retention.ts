import type { Logger } from "@/utils/logger";
import prisma from "@/utils/prisma";

const PURGE_AFTER_MS = 60 * 60 * 1000;

/**
 * Daily cleanup: permanently removes an output deleted more than an hour
 * ago (sources cascade with it), and clears the title/link of any source
 * whose mailbox has since been unlinked. Runs the same regardless of the
 * reasoning-retention route's own settings — this needs none of them.
 */
export async function enforceSavedOutputRetention({
  logger,
}: {
  logger: Logger;
}) {
  const cutoff = new Date(Date.now() - PURGE_AFTER_MS);

  const [purged, sourcesCleared] = await Promise.all([
    prisma.savedOutput.deleteMany({
      where: { deletedAt: { lt: cutoff } },
    }),
    prisma.savedOutputSource.updateMany({
      where: {
        emailAccountId: null,
        OR: [{ title: { not: null } }, { link: { not: null } }],
      },
      data: { title: null, link: null },
    }),
  ]);

  logger.info("Saved output retention", {
    purgedCount: purged.count,
    sourcesClearedCount: sourcesCleared.count,
  });
}
