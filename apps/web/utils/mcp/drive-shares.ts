import prisma from "@/utils/prisma";
import {
  createPdsShareLink,
  getPdsConfig,
  pdsCall,
  type PdsConfig,
} from "@/utils/mcp/pds";
import { resolveDriveSpace, type Base } from "@/utils/mcp/drive-folders";
import { getShareExpiry } from "@/utils/mcp/save-to-drive";
import {
  claimDriveShare,
  clearUncertainDriveShare,
  getUncertainDriveShare,
  getUncertainDriveShareById,
  recordDriveShare,
} from "@/utils/mcp/share-recovery";

export function shareExpiryOptions(now = new Date()) {
  const defaultDays = getShareExpiry();
  const maxDays = getShareExpiry(90);
  const at = (days: number) => {
    const date = new Date(now);
    date.setUTCDate(date.getUTCDate() + days);
    return date.toISOString().slice(0, 10);
  };
  return { defaultDate: at(defaultDays), maxDate: at(maxDays) };
}

export async function createDriveShare(
  input: Base & { spaceId?: string; itemId: string; expiresAt: string },
) {
  const maxDate = shareExpiryOptions().maxDate;
  if (
    input.expiresAt > maxDate ||
    input.expiresAt < new Date().toISOString().slice(0, 10)
  )
    throw new Error("Choose an end date within the allowed sharing period.");
  const space = await resolveDriveSpace(input);
  if (space.spaceKind === "team" && !space.driveConfig.userId)
    throw new Error("Sharing needs your Raven Drive user to be set up.");
  const claimed = await claimDriveShare({
    userId: input.userId,
    driveId: space.driveId,
    itemId: input.itemId,
  });
  if (!claimed) throw new Error("A link is being made. Try again in a moment.");
  const link = await createPdsShareLink({
    config: space.driveConfig,
    driveId: space.driveId,
    fileId: input.itemId,
    expiresInDays: 1,
    expiration: `${input.expiresAt}T23:59:59.999Z`,
    fetchFn: space.fetchFn,
  });
  await recordDriveShare({
    config: space.driveConfig,
    driveId: space.driveId,
    itemId: input.itemId,
    shareId: link.shareId,
    expiresAt: link.expiresAt,
    userId: input.userId,
    fetchFn: space.fetchFn,
    logger: input.logger,
  });
  input.logger.info("Created Raven Drive share link");
  return link;
}

export async function listDriveShares(
  input: Base & { spaceId?: string; itemId: string },
) {
  const space = input.spaceId ? null : await resolveDriveSpace(input);
  const driveId = input.spaceId ?? space!.driveId;
  const shareBaseUrl =
    (input.spaceId ? getPdsConfig()?.shareBaseUrl : undefined) ??
    space?.driveConfig.shareBaseUrl ??
    "";
  const [rows, uncertain] = await Promise.all([
    prisma.ravenDriveLink.findMany({
      where: {
        userId: input.userId,
        spaceId: driveId,
        itemId: input.itemId,
        expiresAt: { gt: new Date() },
      },
      orderBy: { expiresAt: "asc" },
    }),
    getUncertainDriveShare({
      userId: input.userId,
      driveId,
      itemId: input.itemId,
    }).catch(() => null),
  ]);
  const base = shareBaseUrl.endsWith("/") ? shareBaseUrl : `${shareBaseUrl}/`;
  const shares = rows.map((row) => ({
    shareId: row.shareId,
    expiresAt: row.expiresAt.toISOString(),
    url: `${base}${row.shareId}`,
  }));
  if (
    uncertain &&
    new Date(uncertain.expiresAt) > new Date() &&
    !shares.some((share) => share.shareId === uncertain.shareId)
  )
    shares.push({
      shareId: uncertain.shareId,
      expiresAt: new Date(uncertain.expiresAt).toISOString(),
      url: `${base}${uncertain.shareId}`,
    });
  return shares;
}

export async function stopDriveShare(input: Base & { shareId: string }) {
  const row = await prisma.ravenDriveLink.findFirst({
    where: { userId: input.userId, shareId: input.shareId },
  });
  const uncertain = row
    ? null
    : await getUncertainDriveShareById({
        userId: input.userId,
        shareId: input.shareId,
      });
  if (!row && !uncertain) throw new Error("Share link not found.");
  const driveId = row?.spaceId ?? uncertain!.driveId;
  let callerSpace: Awaited<ReturnType<typeof resolveDriveSpace>> | null = null;
  try {
    callerSpace = await resolveDriveSpace({ ...input, spaceId: driveId });
  } catch {}
  let cancelled = false;
  if (callerSpace) {
    try {
      await cancelShare({ input, driveId, config: callerSpace.driveConfig });
      cancelled = true;
    } catch {}
  }
  if (!cancelled) {
    const space = serverDriveSpace(driveId);
    await cancelShare({ input, driveId, config: space.driveConfig });
  }
  await removeStoppedShare();
  input.logger.info("Stopped Raven Drive share link");
  return { stopped: true };

  async function removeStoppedShare() {
    if (row)
      await prisma.ravenDriveLink.deleteMany({
        where: { userId: input.userId, shareId: row.shareId },
      });
    if (uncertain) await clearUncertainDriveShare(uncertain);
  }
}

async function cancelShare({
  input,
  driveId,
  config,
}: {
  input: Base & { shareId: string };
  driveId: string;
  config: PdsConfig;
}): Promise<void> {
  try {
    await pdsCall(
      config,
      "/v2/share_link/cancel",
      { drive_id: driveId, share_id: input.shareId },
      input.fetchFn ?? fetch,
      { retryable: false, logger: input.logger },
    );
    return;
  } catch (error) {
    const status =
      error instanceof Error
        ? (error as { status?: number }).status
        : undefined;
    if (status === 404 || status === 410) return;
    throw error;
  }
}

function serverDriveSpace(driveId: string) {
  const config = getPdsConfig();
  if (!config?.accessKeyId || !config.accessKeySecret)
    throw new Error("The Raven Drive admin key is not set up.");
  return {
    driveId,
    driveConfig: { ...config, apiKey: undefined },
  };
}
