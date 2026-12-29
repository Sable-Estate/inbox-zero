import prisma from "@/utils/prisma";
import { pdsCall, type PdsConfig } from "@/utils/mcp/pds";
import type { Logger } from "@/utils/logger";
import { isDuplicateError } from "@/utils/prisma-helpers";

const ATTEMPTS = 3;

export async function recordDriveShare({
  config,
  driveId,
  itemId,
  shareId,
  expiresAt,
  userId,
  fetchFn,
  logger,
}: {
  config: PdsConfig;
  driveId: string;
  itemId: string;
  shareId: string;
  expiresAt: string;
  userId: string;
  fetchFn: typeof fetch;
  logger: Logger;
}) {
  const data = {
    userId,
    spaceId: driveId,
    itemId,
    shareId,
    expiresAt: new Date(expiresAt),
  };
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    try {
      await prisma.ravenDriveLink.create({ data });
      return;
    } catch (error) {
      if (attempt > 0 && isDuplicateError(error, "shareId")) return;
      if (attempt === ATTEMPTS - 1) {
        await cancelUnrecordedShare();
        throw new Error("No share link was made. Try again.");
      }
    }
  }

  async function cancelUnrecordedShare() {
    for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
      try {
        await pdsCall(
          config,
          "/v2/share_link/cancel",
          { drive_id: driveId, share_id: shareId },
          fetchFn,
          { retryable: false, logger },
        );
        return;
      } catch (error) {
        if (attempt === ATTEMPTS - 1)
          logger.warn("Share link cancellation failed; it will expire", {
            errorName: error instanceof Error ? error.name : typeof error,
          });
      }
    }
  }
}
