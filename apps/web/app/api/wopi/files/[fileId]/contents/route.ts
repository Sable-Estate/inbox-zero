import { NextResponse } from "next/server";
import { withError } from "@/utils/middleware";
import { getLock } from "@/utils/collabora/lock";
import { authorizeWopi, refuse } from "@/utils/collabora/wopi-access";
import {
  DriveFileError,
  getDriveFileMetadata,
  openDriveFile,
} from "@/utils/mcp/drive-read";
import {
  measureBody,
  holdsContent,
  saveNewVersion,
  SaveVersionError,
} from "@/utils/mcp/pds-overwrite";
import { PDS_MAX_FILE_BYTES } from "@/utils/mcp/pds";

export const maxDuration = 300;

type Context = { params: Promise<{ fileId: string }> };

/** WOPI GetFile. */
export const GET = withError("wopi/get-file", async (request, context) => {
  const { fileId: ref } = await (context as Context).params;
  const access = await authorizeWopi(request, ref);
  if (access instanceof NextResponse) return access;
  const { claims, space } = access;
  try {
    const { stream } = await openDriveFile({
      userId: claims.userId,
      emailAccountId: claims.emailAccountId,
      spaceId: claims.spaceId,
      itemId: claims.fileId,
      excludeTrashed: true,
      maxBytes: PDS_MAX_FILE_BYTES,
      fetchFn: space.fetchFn,
      signal: request.signal,
    });
    return new Response(stream, {
      headers: {
        "Content-Type": "application/octet-stream",
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch (error) {
    if (error instanceof DriveFileError && error.code !== "upstream")
      return refuse(404);
    request.logger.warn("The editor could not get a drive file", {
      errorName: error instanceof Error ? error.name : typeof error,
    });
    return refuse(500);
  }
});

/** WOPI PutFile: a new version of the same file. */
export const POST = withError("wopi/put-file", async (request, context) => {
  const { fileId: ref } = await (context as Context).params;
  const access = await authorizeWopi(request, ref, { write: true });
  if (access instanceof NextResponse) return access;
  const { claims, space } = access;

  const current = await getLock(ref);
  const sentLock = request.headers.get("x-wopi-lock") ?? "";
  if (current === null || current !== sentLock)
    return conflict({ "X-WOPI-Lock": current ?? "" });

  const length = request.headers.get("content-length");
  const size = length && /^\d+$/.test(length) ? Number(length) : 0;
  if (!request.body || size <= 0) return refuse(400, { error: "empty" });

  const lookup = {
    userId: claims.userId,
    emailAccountId: claims.emailAccountId,
    spaceId: claims.spaceId,
    itemId: claims.fileId,
    fetchFn: space.fetchFn,
  };
  try {
    const before = await getDriveFileMetadata(lookup);
    const sentAt =
      request.headers.get("x-cool-wopi-timestamp") ??
      request.headers.get("x-lool-wopi-timestamp");
    if (sentAt && sameInstant(sentAt) !== sameInstant(before.updatedAt)) {
      // An answer that got lost: the editor sends the same content again.
      const sent = await measureBody(request.body);
      if (
        sent.length === size &&
        (await holdsContent(
          {
            size: before.size,
            content_hash: before.contentHash,
            content_hash_name: before.contentHashName,
          },
          {
            driveId: claims.driveId,
            fileId: claims.fileId,
            size,
            sha1: sent.sha1,
          },
        ))
      )
        return savedAt(before.updatedAt);
      return refuse(409, { COOLStatusCode: 1010 });
    }

    await saveNewVersion({
      config: space.driveConfig,
      driveId: claims.driveId,
      fileId: claims.fileId,
      size,
      body: request.body,
      fetchFn: space.fetchFn,
      logger: request.logger,
      expectedUpdatedAt: before.updatedAt,
      beforeComplete: async () => {
        if ((await getLock(ref)) !== sentLock)
          throw new SaveVersionError(
            "conflict",
            "The lock changed while saving; nothing was saved.",
          );
      },
    });
    const after = await getDriveFileMetadata(lookup);
    return savedAt(after.updatedAt);
  } catch (error) {
    if (error instanceof SaveVersionError) {
      if (error.code === "changed")
        return refuse(409, { COOLStatusCode: 1010 });
      return error.code === "conflict"
        ? conflict({ "X-WOPI-Lock": (await getLock(ref)) ?? "" })
        : refuse(400, { error: error.code });
    }
    if (error instanceof DriveFileError && error.code !== "upstream")
      return refuse(404);
    request.logger.warn("The editor could not save a drive file", {
      errorName: error instanceof Error ? error.name : typeof error,
    });
    return refuse(500);
  }
});

function savedAt(updatedAt: string | undefined) {
  return NextResponse.json(
    { LastModifiedTime: new Date(sameInstant(updatedAt)).toISOString() },
    { headers: { "Cache-Control": "private, no-store" } },
  );
}

function conflict(headers: Record<string, string>) {
  return new NextResponse("{}", {
    status: 409,
    headers: { ...headers, "Content-Type": "application/json" },
  });
}

function sameInstant(value: string | undefined) {
  const time = value ? Date.parse(value) : Number.NaN;
  return Number.isNaN(time) ? 0 : time;
}
