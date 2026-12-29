import { NextResponse } from "next/server";
import { EMAIL_ACCOUNT_HEADER } from "@/utils/config";
import { getEmailAccount } from "@/utils/redis/account-validation";
import {
  DRIVE_OFF_MESSAGE,
  DRIVE_NOT_LINKED_MESSAGE,
  DRIVE_SETUP_MESSAGE,
} from "@/utils/mcp/drive-access";
import { getPersonalRavenDriveAvailability } from "@/utils/mcp/drive-folders";
import { DriveFileError } from "@/utils/mcp/drive-read";
import type { Logger } from "@/utils/logger";

export const NO_STORE_HEADERS = { "Cache-Control": "private, no-store" };

type RouteRequest = {
  headers: Headers;
  nextUrl: URL;
};

/** The mailbox and space of a drive file request, or the answer to send instead. */
export async function resolveDriveRouteScope(
  request: RouteRequest,
  userId: string,
) {
  const emailAccountId =
    request.headers.get(EMAIL_ACCOUNT_HEADER) ??
    request.nextUrl.searchParams.get("emailAccountId");
  if (!emailAccountId)
    return {
      response: NextResponse.json(
        { error: "Mailbox is required." },
        { status: 400 },
      ),
    };
  const spaceId = request.nextUrl.searchParams.get("spaceId") || undefined;
  if (spaceId) return { emailAccountId, spaceId };

  const email = await getEmailAccount({ emailAccountId, userId });
  if (!email)
    return {
      response: NextResponse.json(
        { error: "Not found." },
        { status: 404, headers: NO_STORE_HEADERS },
      ),
    };
  const availability = await getPersonalRavenDriveAvailability({
    userId,
    email,
  });
  if (availability.ready) return { emailAccountId, spaceId };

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
  return {
    response: NextResponse.json(
      { error: unavailable.error },
      { status: unavailable.status, headers: NO_STORE_HEADERS },
    ),
  };
}

/** Turns a failed drive call into the same answers the file route gives. */
export function driveRouteError(
  error: unknown,
  logger: Logger,
  failure: string,
) {
  if (error instanceof DriveFileError) {
    if (
      error.code === "root" ||
      error.code === "folder" ||
      error.code === "not_found"
    )
      return notFoundResponse();
    if (error.code === "too_large")
      return NextResponse.json(
        { error: error.message },
        { status: 413, headers: NO_STORE_HEADERS },
      );
  }
  if (error instanceof Error && (error as { status?: number }).status === 404)
    return notFoundResponse();
  if (
    error instanceof Error &&
    (error.message === DRIVE_SETUP_MESSAGE ||
      error.message === DRIVE_NOT_LINKED_MESSAGE)
  )
    return NextResponse.json(
      { error: error.message },
      { status: 503, headers: NO_STORE_HEADERS },
    );
  if (error instanceof Error && error.message === DRIVE_OFF_MESSAGE)
    return NextResponse.json(
      { error: DRIVE_OFF_MESSAGE },
      { status: 403, headers: NO_STORE_HEADERS },
    );
  logger.warn(failure, {
    errorName: error instanceof Error ? error.name : typeof error,
    status: (error as { status?: number } | undefined)?.status,
  });
  return NextResponse.json(
    { error: failure },
    { status: 502, headers: NO_STORE_HEADERS },
  );
}

function notFoundResponse() {
  return NextResponse.json(
    { error: "Not found." },
    { status: 404, headers: NO_STORE_HEADERS },
  );
}

const MIME_TYPE_RE = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i;

export function buildAttachmentContentDisposition(rawName: string) {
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

export function sanitizeMimeType(rawMimeType: string) {
  const essence = rawMimeType.split(";")[0]?.trim().toLowerCase() ?? "";
  return MIME_TYPE_RE.test(essence) ? essence : "application/octet-stream";
}
