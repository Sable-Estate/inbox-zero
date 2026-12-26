import { NextResponse } from "next/server";
import { z } from "zod";
import { withEmailAccount } from "@/utils/middleware";
import { createBrowserUpload } from "@/utils/mcp/browser-upload";

const inputSchema = z.object({
  spaceId: z.string().trim().min(1).max(128).optional(),
  folderId: z.string().trim().min(1).max(128).optional(),
  name: z.string().trim().min(1).max(255),
  size: z.number().int().nonnegative().safe(),
  mimeType: z.string().trim().min(1).max(255),
  partHashes: z
    .array(z.string().regex(/^[a-f0-9]{64}$/))
    .min(1)
    .max(10_000),
});

const SAFE_UPLOAD_ERRORS = new Set([
  "This file is already being uploaded. Try again shortly.",
  "There is not enough room in this drive space.",
  "Raven Drive did not start the upload.",
  "A file can have at most 10,000 parts.",
  "The file parts do not match its size.",
  "The file size is invalid.",
  "The file part hashes are invalid.",
]);

export const POST = withEmailAccount(
  "user/raven-drive/uploads",
  async (request) => {
    try {
      const input = inputSchema.parse(await request.json());
      const result = await createBrowserUpload({
        ...input,
        userId: request.auth.userId,
        emailAccountId: request.auth.emailAccountId,
        logger: request.logger,
      });
      return NextResponse.json(result, {
        headers: { "Cache-Control": "private, no-store" },
      });
    } catch (error) {
      request.logger.warn("Could not start Raven Drive upload", {
        errorName: error instanceof Error ? error.name : typeof error,
      });
      const message =
        error instanceof Error && SAFE_UPLOAD_ERRORS.has(error.message)
          ? error.message
          : "Could not start the upload.";
      return NextResponse.json({ error: message }, { status: 400 });
    }
  },
);
