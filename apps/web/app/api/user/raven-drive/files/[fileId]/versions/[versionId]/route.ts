import { z } from "zod";
import { withAuth } from "@/utils/middleware";
import {
  driveRouteError,
  resolveDriveRouteScope,
} from "@/utils/mcp/drive-route-guard";
import { openFileVersion } from "@/utils/mcp/pds-versions";

export const maxDuration = 300;

const MIME_TYPE_RE = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i;
const paramsSchema = z.object({
  fileId: z.string().trim().min(1).max(128),
  versionId: z.string().trim().min(1).max(256),
});

export const GET = withAuth(
  "user/raven-drive/files/versions/download",
  async (request, context) => {
    const { userId } = request.auth;
    const { fileId, versionId } = paramsSchema.parse(await context.params);
    const scope = await resolveDriveRouteScope(request, userId);
    if (scope.response) return scope.response;

    try {
      const { file, stream } = await openFileVersion({
        userId,
        emailAccountId: scope.emailAccountId,
        spaceId: scope.spaceId,
        itemId: fileId,
        versionId,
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
      return driveRouteError(
        error,
        request.logger,
        "Could not download the version from Raven Drive.",
      );
    }
  },
);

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
