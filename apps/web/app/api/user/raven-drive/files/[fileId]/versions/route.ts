import { NextResponse } from "next/server";
import { z } from "zod";
import { withAuth } from "@/utils/middleware";
import {
  driveRouteError,
  NO_STORE_HEADERS,
  resolveDriveRouteScope,
} from "@/utils/mcp/drive-route-guard";
import { listFileVersions } from "@/utils/mcp/pds-versions";

const paramsSchema = z.object({ fileId: z.string().trim().min(1).max(128) });
const querySchema = z.object({
  marker: z.string().trim().min(1).max(512).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});

export const GET = withAuth(
  "user/raven-drive/files/versions",
  async (request, context) => {
    const { userId } = request.auth;
    const { fileId } = paramsSchema.parse(await context.params);
    const query = querySchema.safeParse({
      marker: request.nextUrl.searchParams.get("marker") || undefined,
      limit: request.nextUrl.searchParams.get("limit") || undefined,
    });
    if (!query.success)
      return NextResponse.json({ error: "Invalid request." }, { status: 400 });
    const scope = await resolveDriveRouteScope(request, userId);
    if (scope.response) return scope.response;

    try {
      const { versions, nextMarker } = await listFileVersions({
        userId,
        emailAccountId: scope.emailAccountId,
        spaceId: scope.spaceId,
        itemId: fileId,
        ...query.data,
      });
      return NextResponse.json(
        { versions, nextMarker },
        { headers: NO_STORE_HEADERS },
      );
    } catch (error) {
      return driveRouteError(
        error,
        request.logger,
        "Could not list earlier versions from Raven Drive.",
      );
    }
  },
);
