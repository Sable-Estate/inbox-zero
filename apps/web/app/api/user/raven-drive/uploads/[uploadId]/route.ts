import { NextResponse } from "next/server";
import { z } from "zod";
import { withEmailAccount } from "@/utils/middleware";
import {
  completeBrowserUpload,
  uploadBrowserPart,
} from "@/utils/mcp/browser-upload";
import { PDS_PART_BYTES } from "@/utils/mcp/pds-browser";

const paramsSchema = z.object({ uploadId: z.uuid() });

export const PUT = withEmailAccount(
  "user/raven-drive/uploads/part",
  async (request, context) => {
    try {
      const { uploadId } = paramsSchema.parse(await context.params);
      const partNumber = Number(request.headers.get("x-part-number"));
      const partHash = request.headers.get("x-part-sha256") || "";
      if (
        !Number.isInteger(partNumber) ||
        partNumber < 1 ||
        partNumber > 10_000 ||
        !/^[a-f0-9]{64}$/.test(partHash)
      )
        return NextResponse.json(
          { error: "Invalid file part." },
          { status: 400 },
        );
      const declaredBytes = Number(request.headers.get("content-length"));
      if (Number.isFinite(declaredBytes) && declaredBytes > PDS_PART_BYTES)
        return NextResponse.json(
          { error: "File part is too large." },
          { status: 413 },
        );
      let content: Buffer;
      try {
        content = await readPart(request);
      } catch {
        return NextResponse.json(
          { error: "File part is too large." },
          { status: 413 },
        );
      }
      const result = await uploadBrowserPart({
        uploadId,
        partNumber,
        partHash,
        content,
        userId: request.auth.userId,
        emailAccountId: request.auth.emailAccountId,
        logger: request.logger,
      });
      return NextResponse.json(result);
    } catch (error) {
      request.logger.warn("Could not upload Raven Drive part", {
        errorName: error instanceof Error ? error.name : typeof error,
      });
      return NextResponse.json(
        { error: "This file part could not be uploaded." },
        { status: 400 },
      );
    }
  },
);

export const POST = withEmailAccount(
  "user/raven-drive/uploads/complete",
  async (request, context) => {
    try {
      const { uploadId } = paramsSchema.parse(await context.params);
      const result = await completeBrowserUpload({
        uploadId,
        userId: request.auth.userId,
        emailAccountId: request.auth.emailAccountId,
        logger: request.logger,
      });
      return NextResponse.json(result);
    } catch (error) {
      request.logger.warn("Could not complete Raven Drive upload", {
        errorName: error instanceof Error ? error.name : typeof error,
      });
      return NextResponse.json(
        { error: "The upload is not complete yet." },
        { status: 400 },
      );
    }
  },
);

async function readPart(request: Request) {
  if (!request.body) return Buffer.alloc(0);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(chunks);
    size += value.byteLength;
    if (size > PDS_PART_BYTES) {
      await reader.cancel();
      throw new Error("File part is too large.");
    }
    chunks.push(value);
  }
}
