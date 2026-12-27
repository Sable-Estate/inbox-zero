import { NextResponse } from "next/server";
import { z } from "zod";
import { withAuth } from "@/utils/middleware";
import {
  driveRouteError,
  NO_STORE_HEADERS,
  resolveDriveRouteScope,
} from "@/utils/mcp/drive-route-guard";
import { restoreFileVersion } from "@/utils/mcp/pds-versions";

const paramsSchema = z.object({
  fileId: z.string().trim().min(1).max(128),
  versionId: z.string().trim().min(1).max(256),
});

export const POST = withAuth(
  "user/raven-drive/files/versions/restore",
  async (request, context) => {
    const { userId } = request.auth;
    const { fileId, versionId } = paramsSchema.parse(await context.params);
    const scope = await resolveDriveRouteScope(request, userId);
    if (scope.response) return scope.response;

    try {
      const result = await restoreFileVersion({
        userId,
        emailAccountId: scope.emailAccountId,
        spaceId: scope.spaceId,
        itemId: fileId,
        versionId,
      });
      return NextResponse.json(result, { headers: NO_STORE_HEADERS });
    } catch (error) {
      return driveRouteError(
        error,
        request.logger,
        "Could not restore the version in Raven Drive.",
      );
    }
  },
);
