import { NextResponse } from "next/server";
import { env } from "@/env";
import { getCollaboraConfig } from "@/utils/collabora/config";
import { withError } from "@/utils/middleware";
import {
  getLock,
  refreshLock,
  releaseLock,
  swapLock,
  takeLock,
} from "@/utils/collabora/lock";
import { authorizeWopi, refuse } from "@/utils/collabora/wopi-access";
import { DriveFileError, getDriveFileMetadata } from "@/utils/mcp/drive-read";

export const maxDuration = 60;

type Context = { params: Promise<{ fileId: string }> };

/** WOPI CheckFileInfo. */
export const GET = withError(
  "wopi/check-file-info",
  async (request, context) => {
    const { fileId: ref } = await (context as Context).params;
    const access = await authorizeWopi(request, ref);
    if (access instanceof NextResponse) return access;
    const { claims, space, canWrite } = access;

    try {
      const meta = await getDriveFileMetadata({
        userId: claims.userId,
        emailAccountId: claims.emailAccountId,
        spaceId: claims.spaceId,
        itemId: claims.fileId,
        fetchFn: space.fetchFn,
      });
      if (meta.kind === "folder") return refuse(404);
      return NextResponse.json(
        {
          BaseFileName: meta.name,
          OwnerId: claims.driveId,
          UserId: claims.userId,
          UserFriendlyName: space.emailAccount.email,
          Size: meta.size ?? 0,
          Version: meta.updatedAt ?? "",
          LastModifiedTime: toIso(meta.updatedAt),
          UserCanWrite: canWrite,
          ReadOnly: !canWrite,
          UserCanNotWriteRelative: true,
          SupportsLocks: true,
          SupportsGetLock: true,
          SupportsUpdate: true,
          // The free editor opens its welcome window for everyone except
          // guests, and offers no setting to turn it off; the flag only
          // matters to the editor's AI assistant, which is off.
          UserExtraInfo: { is_guest: true },
          PostMessageOrigin: new URL(env.NEXT_PUBLIC_BASE_URL).origin,
        },
        { headers: { "Cache-Control": "private, no-store" } },
      );
    } catch (error) {
      if (isMissing(error)) return refuse(404);
      request.logger.warn("The editor could not read a drive file", {
        errorName: error instanceof Error ? error.name : typeof error,
      });
      return refuse(500);
    }
  },
);

/** WOPI Lock, GetLock, RefreshLock, Unlock and UnlockAndRelock (X-WOPI-Override). */
export const POST = withError("wopi/lock", async (request, context) => {
  const { fileId: ref } = await (context as Context).params;
  if (!getCollaboraConfig()) return refuse(404);
  const override = request.headers.get("x-wopi-override")?.toUpperCase();
  if (
    !override ||
    !["LOCK", "GET_LOCK", "REFRESH_LOCK", "UNLOCK"].includes(override)
  )
    return refuse(501);
  const access = await authorizeWopi(request, ref, {
    write: override !== "GET_LOCK",
  });
  if (access instanceof NextResponse) return access;

  const lock = request.headers.get("x-wopi-lock") ?? "";
  if (override === "GET_LOCK")
    return lockHeader(200, (await getLock(ref)) ?? "");
  if (!lock) return refuse(400);

  const oldLock = request.headers.get("x-wopi-oldlock");
  const result =
    override === "LOCK"
      ? oldLock
        ? await swapLock(ref, oldLock, lock)
        : await takeLock(ref, lock)
      : override === "REFRESH_LOCK"
        ? await refreshLock(ref, lock)
        : await releaseLock(ref, lock);
  if (result.ok) return lockHeader(200, override === "UNLOCK" ? "" : lock);
  return lockHeader(409, result.current);
});

function lockHeader(status: number, lock: string) {
  return new NextResponse("{}", {
    status,
    headers: {
      "X-WOPI-Lock": lock,
      "Content-Type": "application/json",
      "Cache-Control": "private, no-store",
    },
  });
}

function toIso(value: string | undefined) {
  const time = value ? Date.parse(value) : Number.NaN;
  return Number.isNaN(time)
    ? new Date(0).toISOString()
    : new Date(time).toISOString();
}

function isMissing(error: unknown) {
  if (error instanceof DriveFileError) return error.code !== "upstream";
  return (error as { status?: number })?.status === 404;
}
