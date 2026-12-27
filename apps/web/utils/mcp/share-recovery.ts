import { createHash } from "node:crypto";
import prisma from "@/utils/prisma";
import { redis } from "@/utils/redis";
import { pdsCall, type PdsConfig } from "@/utils/mcp/pds";
import type { Logger } from "@/utils/logger";

const ATTEMPTS = 3;
const CLAIM_TTL_SECONDS = 120;

export type UncertainDriveShare = {
  shareId: string;
  expiresAt: string;
};

export type LocatedUncertainDriveShare = UncertainDriveShare & {
  userId: string;
  driveId: string;
  itemId: string;
};

export class DriveShareUncertainError extends Error {
  constructor() {
    super(
      "A share link may exist, but nobody else has received it. Try again with the same file; a new link will not be made while this one is uncertain.",
    );
    this.name = "DriveShareUncertainError";
  }
}

export async function claimDriveShare({
  userId,
  driveId,
  itemId,
}: {
  userId: string;
  driveId: string;
  itemId: string;
}): Promise<boolean> {
  const result = await redis.set(
    uncertainShareKey({ userId, driveId, itemId }),
    { status: "creating" },
    { nx: true, ex: CLAIM_TTL_SECONDS },
  );
  return result !== null;
}

export async function releaseDriveShare({
  userId,
  driveId,
  itemId,
}: {
  userId: string;
  driveId: string;
  itemId: string;
}) {
  await redis
    .del(uncertainShareKey({ userId, driveId, itemId }))
    .catch(() => undefined);
}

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
  const key = uncertainShareKey({ userId, driveId, itemId });
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    try {
      await prisma.ravenDriveLink.create({ data });
      break;
    } catch {
      if (attempt === ATTEMPTS - 1) return recoverUnrecordedShare();
    }
  }
  await redis.del(key).catch(() => undefined);

  async function recoverUnrecordedShare(): Promise<void> {
    let cancelled = false;
    for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
      try {
        await pdsCall(
          config,
          "/v2/share_link/cancel",
          { drive_id: driveId, share_id: shareId },
          fetchFn,
          { retryable: false, logger },
        );
        cancelled = true;
        break;
      } catch {}
    }
    if (cancelled) {
      await redis.del(key).catch(() => undefined);
      throw new Error("No share link was made. Try again.");
    }

    const ttl = Math.max(
      1,
      Math.ceil((new Date(expiresAt).getTime() - Date.now()) / 1000),
    );
    await Promise.all([
      redis.set(key, { shareId, expiresAt }, { ex: ttl }),
      redis.set(
        uncertainShareIdKey(shareId),
        { shareId, expiresAt, userId, driveId, itemId },
        { ex: ttl },
      ),
    ]).catch(() => undefined);
    throw new DriveShareUncertainError();
  }
}

export async function getUncertainDriveShare(place: {
  userId: string;
  driveId: string;
  itemId: string;
}): Promise<UncertainDriveShare | null> {
  const value = await redis.get<UncertainDriveShare>(uncertainShareKey(place));
  return value?.shareId && value.expiresAt ? value : null;
}

export async function getUncertainDriveShareById({
  userId,
  shareId,
}: {
  userId: string;
  shareId: string;
}): Promise<LocatedUncertainDriveShare | null> {
  const value = await redis.get<LocatedUncertainDriveShare>(
    uncertainShareIdKey(shareId),
  );
  return value?.userId === userId ? value : null;
}

export async function clearUncertainDriveShare(
  share: LocatedUncertainDriveShare,
) {
  await Promise.all([
    redis.del(uncertainShareKey(share)).catch(() => undefined),
    redis.del(uncertainShareIdKey(share.shareId)).catch(() => undefined),
  ]);
}

function uncertainShareIdKey(shareId: string) {
  return `raven-drive-uncertain-share-id:${shareId}`;
}

function uncertainShareKey({
  userId,
  driveId,
  itemId,
}: {
  userId: string;
  driveId: string;
  itemId: string;
}) {
  const hash = createHash("sha256")
    .update([userId, driveId, itemId].join("\0"))
    .digest("hex");
  return `raven-drive-uncertain-share:${hash}`;
}
