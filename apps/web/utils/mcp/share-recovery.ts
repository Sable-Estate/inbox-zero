import prisma from "@/utils/prisma";
import { pdsCall, type PdsConfig } from "@/utils/mcp/pds";
import type { Logger } from "@/utils/logger";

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
  try {
    await prisma.ravenDriveLink.create({ data });
    return;
  } catch {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await pdsCall(
          config,
          "/v2/share_link/cancel",
          { drive_id: driveId, share_id: shareId },
          fetchFn,
          { retryable: false, logger },
        );
        throw new Error("No share link was made. Try again.");
      } catch (error) {
        if (error instanceof Error && error.message.startsWith("No share link"))
          throw error;
      }
    }
    await prisma.ravenDriveLink.create({ data });
  }
}
