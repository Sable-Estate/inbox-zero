import { NextResponse } from "next/server";
import { z } from "zod";
import { withAuth } from "@/utils/middleware";
import { EMAIL_ACCOUNT_HEADER } from "@/utils/config";
import { getEmailAccount } from "@/utils/redis/account-validation";
import {
  DRIVE_OFF_MESSAGE,
  DRIVE_NOT_LINKED_MESSAGE,
  DRIVE_SETUP_MESSAGE,
} from "@/utils/mcp/drive-access";
import {
  buildAttachmentContentDisposition,
  sanitizeMimeType,
} from "@/utils/mcp/drive-route-guard";
import { getPersonalRavenDriveAvailability } from "@/utils/mcp/drive-folders";
import {
  DriveFileError,
  getDriveFileMetadata,
  openDriveFile,
} from "@/utils/mcp/drive-read";

export const maxDuration = 300;

const NO_STORE_HEADERS = { "Cache-Control": "private, no-store" };

const fileParamsSchema = z.object({
  fileId: z.string().trim().min(1).max(128),
});

export const GET = withAuth(
  "user/raven-drive/files/download",
  async (request, context) => {
    const { userId } = request.auth;
    const { fileId } = fileParamsSchema.parse(await context.params);
    const emailAccountId =
      request.headers.get(EMAIL_ACCOUNT_HEADER) ??
      request.nextUrl.searchParams.get("emailAccountId");
    if (!emailAccountId)
      return NextResponse.json(
        { error: "Mailbox is required." },
        { status: 400 },
      );
    const spaceId = request.nextUrl.searchParams.get("spaceId") || undefined;
    if (!spaceId) {
      const email = await getEmailAccount({ emailAccountId, userId });
      if (!email)
        return NextResponse.json(
          { error: "Not found." },
          { status: 404, headers: NO_STORE_HEADERS },
        );
      const availability = await getPersonalRavenDriveAvailability({
        userId,
        email,
      });
      if (!availability.ready) {
        const unavailable =
          availability.reason === "off"
            ? { error: DRIVE_OFF_MESSAGE, status: 403 }
            : availability.reason === "link_ended"
              ? {
                  error: "Raven Drive is not available for this account.",
                  status: 403,
                }
              : availability.reason === "setting_up"
                ? { error: DRIVE_SETUP_MESSAGE, status: 503 }
                : availability.reason === "not_linked"
                  ? { error: DRIVE_NOT_LINKED_MESSAGE, status: 503 }
                  : {
                      error: "Raven Drive is not set up on this server.",
                      status: 503,
                    };
        return NextResponse.json(
          { error: unavailable.error },
          { status: unavailable.status, headers: NO_STORE_HEADERS },
        );
      }
    }

    try {
      if (request.nextUrl.searchParams.get("metadata") === "1") {
        const item = await getDriveFileMetadata({
          userId,
          emailAccountId,
          itemId: fileId,
          spaceId,
        });
        return NextResponse.json({ item }, { headers: NO_STORE_HEADERS });
      }
      const { file, stream } = await openDriveFile({
        userId,
        emailAccountId,
        itemId: fileId,
        spaceId,
        excludeTrashed: true,
        maxBytes: Number.MAX_SAFE_INTEGER,
        signal: request.signal,
      });

      return new Response(stream, {
        headers: {
          "Content-Type": sanitizeMimeType(file.mimeType),
          "Content-Disposition": buildAttachmentContentDisposition(file.name),
          "Cache-Control": "private, no-store",
          "X-Content-Type-Options": "nosniff",
        },
      });
    } catch (error) {
      if (error instanceof DriveFileError) {
        if (
          error.code === "root" ||
          error.code === "folder" ||
          error.code === "not_found"
        ) {
          return NextResponse.json(
            { error: "Not found." },
            { status: 404, headers: NO_STORE_HEADERS },
          );
        }
        if (error.code === "too_large") {
          return NextResponse.json(
            { error: error.message },
            { status: 413, headers: NO_STORE_HEADERS },
          );
        }
        request.logger.warn("Could not download Raven Drive file", {
          errorName: error.name,
          code: error.code,
          status: error.status,
        });
        return NextResponse.json(
          { error: "Could not download the file from Raven Drive." },
          { status: 502, headers: NO_STORE_HEADERS },
        );
      }

      if (isNotFoundStatus(error)) {
        return NextResponse.json(
          { error: "Not found." },
          { status: 404, headers: NO_STORE_HEADERS },
        );
      }

      if (
        error instanceof Error &&
        (error.message === DRIVE_SETUP_MESSAGE ||
          error.message === DRIVE_NOT_LINKED_MESSAGE)
      ) {
        return NextResponse.json(
          { error: error.message },
          { status: 503, headers: NO_STORE_HEADERS },
        );
      }

      request.logger.warn("Could not download Raven Drive file", {
        errorName: error instanceof Error ? error.name : typeof error,
        status:
          error instanceof Error
            ? (error as { status?: number }).status
            : undefined,
      });
      return NextResponse.json(
        { error: "Could not download the file from Raven Drive." },
        { status: 502, headers: NO_STORE_HEADERS },
      );
    }
  },
);

function isNotFoundStatus(error: unknown) {
  return (
    error instanceof Error && (error as { status?: number }).status === 404
  );
}
