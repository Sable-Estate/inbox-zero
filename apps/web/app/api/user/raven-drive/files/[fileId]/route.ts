import { EMAIL_ATTACHMENT_LIMITS } from "@inboxzero/email-editor/core";
import { NextResponse } from "next/server";
import { z } from "zod";
import { withEmailAccount } from "@/utils/middleware";
import {
  DRIVE_OFF_MESSAGE,
  DRIVE_SETUP_MESSAGE,
} from "@/utils/mcp/drive-access";
import {
  getPersonalRavenDriveAvailability,
  type PersonalRavenDriveAvailability,
} from "@/utils/mcp/drive-folders";
import { DriveFileError, openDriveFile } from "@/utils/mcp/drive-read";

export const maxDuration = 300;

const NO_STORE_HEADERS = { "Cache-Control": "private, no-store" };
const MIME_TYPE_RE = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i;

const fileParamsSchema = z.object({
  fileId: z.string().trim().min(1).max(128),
});

export const GET = withEmailAccount(
  "user/raven-drive/files/download",
  async (request, context) => {
    const { userId, emailAccountId, email } = request.auth;
    const { fileId } = fileParamsSchema.parse(await context.params);

    const availability = await getPersonalRavenDriveAvailability({
      userId,
      email,
    });
    if (!availability.ready) {
      return unavailableResponse(availability);
    }

    try {
      const { file, stream } = await openDriveFile({
        userId,
        emailAccountId,
        itemId: fileId,
        excludeTrashed: true,
        maxBytes: EMAIL_ATTACHMENT_LIMITS.maxFileBytes,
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

      if (error instanceof Error && error.message === DRIVE_SETUP_MESSAGE) {
        return NextResponse.json(
          { error: DRIVE_SETUP_MESSAGE },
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

function unavailableResponse(
  availability: Extract<PersonalRavenDriveAvailability, { ready: false }>,
) {
  switch (availability.reason) {
    case "off":
      return NextResponse.json(
        { error: DRIVE_OFF_MESSAGE },
        { status: 403, headers: NO_STORE_HEADERS },
      );
    case "link_ended":
      return NextResponse.json(
        { error: "Raven Drive is not available for this account." },
        { status: 403, headers: NO_STORE_HEADERS },
      );
    case "not_linked":
      return NextResponse.json(
        { error: DRIVE_SETUP_MESSAGE },
        { status: 503, headers: NO_STORE_HEADERS },
      );
    case "unconfigured":
      return NextResponse.json(
        { error: "Raven Drive is not set up on this server." },
        { status: 503, headers: NO_STORE_HEADERS },
      );
  }
}

function buildAttachmentContentDisposition(rawName: string) {
  const cleaned =
    Array.from(rawName.toWellFormed().replace(/[\r\n\p{Cc}]+/gu, " "))
      .slice(0, 200)
      .join("")
      .trim() || "file";
  const fallback = cleaned.replace(/[^\x20-\x7e]|["\\]/g, "_").trim() || "file";
  const encoded = encodeURIComponent(cleaned).replace(
    /[!'()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

function sanitizeMimeType(rawMimeType: string) {
  const essence = rawMimeType.split(";")[0]?.trim().toLowerCase() ?? "";
  return MIME_TYPE_RE.test(essence) ? essence : "application/octet-stream";
}

function isNotFoundStatus(error: unknown) {
  return (
    error instanceof Error && (error as { status?: number }).status === 404
  );
}
