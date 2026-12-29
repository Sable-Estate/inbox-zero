import { NextResponse } from "next/server";
import { z } from "zod";
import { withEmailAccount } from "@/utils/middleware";
import {
  DRIVE_OFF_MESSAGE,
  DRIVE_NOT_LINKED_MESSAGE,
  DRIVE_SETUP_MESSAGE,
} from "@/utils/mcp/drive-access";
import {
  getDriveFolderPath,
  getPersonalRavenDriveAvailability,
  listDriveFilesForMcp,
  type PersonalRavenDriveAvailability,
} from "@/utils/mcp/drive-folders";

const NO_STORE_HEADERS = { "Cache-Control": "private, no-store" };

const listFilesQuerySchema = z.object({
  folderId: z.string().trim().min(1).max(128).optional(),
  marker: z.string().trim().min(1).max(2048).optional(),
  spaceId: z.string().trim().min(1).max(128).optional(),
});

export type RavenDriveFileItem = {
  id: string;
  name: string;
  kind: "folder" | "file";
  size?: number;
  updatedAt?: string;
  trashedAt?: string;
  starred?: boolean;
  parentId?: string;
};

export type GetRavenDriveFilesResponse = {
  folderId: string;
  items: RavenDriveFileItem[];
  nextMarker: string | null;
  path?: { id: string; name: string }[];
};

export const GET = withEmailAccount(
  "user/raven-drive/files",
  async (request) => {
    const { userId, emailAccountId, email } = request.auth;
    const params = request.nextUrl.searchParams;
    const query = listFilesQuerySchema.parse({
      folderId: params.get("folderId") ?? undefined,
      marker: params.get("marker") ?? undefined,
      spaceId: params.get("spaceId") ?? undefined,
    });

    if (!query.spaceId) {
      const availability = await getPersonalRavenDriveAvailability({
        userId,
        email,
      });
      if (!availability.ready) return unavailableResponse(availability);
    }

    try {
      const result = await listDriveFilesForMcp({
        userId,
        emailAccountId,
        folderId: query.folderId,
        marker: query.marker,
        spaceId: query.spaceId,
        logger: request.logger,
      });

      const items: RavenDriveFileItem[] = result.items.map((item) => ({
        id: item.id,
        name: item.name,
        kind: item.kind === "folder" ? "folder" : "file",
        ...(item.size !== undefined ? { size: item.size } : {}),
        ...(item.updatedAt !== undefined ? { updatedAt: item.updatedAt } : {}),
        ...(item.trashedAt !== undefined ? { trashedAt: item.trashedAt } : {}),
        ...(item.starred !== undefined ? { starred: item.starred } : {}),
        ...(item.parentId !== undefined ? { parentId: item.parentId } : {}),
      }));

      const path = await getDriveFolderPath({
        userId,
        emailAccountId,
        folderId: result.folderId,
        spaceId: query.spaceId,
      });
      return NextResponse.json(
        {
          folderId: result.folderId,
          items,
          nextMarker: result.nextMarker ?? null,
          path,
        } satisfies GetRavenDriveFilesResponse,
        { headers: NO_STORE_HEADERS },
      );
    } catch (error) {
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
      request.logger.warn("Could not list Raven Drive files", {
        errorName: error instanceof Error ? error.name : typeof error,
        status: errorStatus(error),
      });
      return NextResponse.json(
        { error: "Could not load Raven Drive files." },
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
    case "setting_up":
      return NextResponse.json(
        { error: DRIVE_SETUP_MESSAGE },
        { status: 503, headers: NO_STORE_HEADERS },
      );
    case "not_linked":
      return NextResponse.json(
        { error: DRIVE_NOT_LINKED_MESSAGE },
        { status: 503, headers: NO_STORE_HEADERS },
      );
    case "unconfigured":
      return NextResponse.json(
        { error: "Raven Drive is not set up on this server." },
        { status: 503, headers: NO_STORE_HEADERS },
      );
  }
}

function errorStatus(error: unknown) {
  return error instanceof Error
    ? (error as { status?: number }).status
    : undefined;
}

function isNotFoundStatus(error: unknown) {
  return errorStatus(error) === 404;
}
