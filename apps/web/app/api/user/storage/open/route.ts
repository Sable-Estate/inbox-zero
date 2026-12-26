import { NextResponse } from "next/server";
import { withAuth } from "@/utils/middleware";
import prisma from "@/utils/prisma";
import { pdsCall } from "@/utils/mcp/pds";
import { resolveDriveSpace } from "@/utils/mcp/drive-folders";
import { teamSpaceAccessWhere } from "@/utils/storage-ledger/space-access";

const DOWNLOAD_EXPIRE_SEC = 600;

// A browser link carries no mailbox header, so the row is found by id for the
// signed-in person alone. The row must pass the same team-space rule as every
// reader; the file's own space then hands out a short-lived address.
export const GET = withAuth("user/storage/open", async (request) => {
  const { userId } = request.auth;
  const id = new URL(request.url).searchParams.get("id");
  if (!id) return notFound();

  const row = await prisma.storageFile.findFirst({
    where: {
      id,
      source: "raven_drive",
      deletedAt: null,
      emailAccount: { userId },
      AND: [await teamSpaceAccessWhere({ userId })],
    },
    select: { fileId: true, spaceId: true, emailAccountId: true },
  });
  if (!row) return notFound();

  try {
    const { driveConfig, driveId, fetchFn } = await resolveDriveSpace({
      userId,
      emailAccountId: row.emailAccountId,
      spaceId: row.spaceId ?? undefined,
    });
    const download = await pdsCall<{ url?: string }>(
      driveConfig,
      "/v2/file/get_download_url",
      {
        drive_id: driveId,
        file_id: row.fileId,
        expire_sec: DOWNLOAD_EXPIRE_SEC,
      },
      fetchFn,
    );
    if (!download.url) return notFound();
    return NextResponse.redirect(download.url, {
      status: 302,
      headers: { "Cache-Control": "no-store" },
    });
  } catch (error) {
    request.logger.warn("Could not open a Raven Drive file", {
      errorName: error instanceof Error ? error.name : "UnknownError",
    });
    return notFound();
  }
});

function notFound() {
  return NextResponse.json({ error: "Not found" }, { status: 404 });
}
