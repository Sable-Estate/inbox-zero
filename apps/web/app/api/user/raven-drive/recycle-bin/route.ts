import { NextResponse } from "next/server";
import { withEmailAccount } from "@/utils/middleware";
import { listRecycleBinForMcp } from "@/utils/mcp/drive-folders";

export const GET = withEmailAccount(
  "user/raven-drive/recycle-bin",
  async (request) => {
    const params = request.nextUrl.searchParams;
    try {
      const result = await listRecycleBinForMcp({
        userId: request.auth.userId,
        emailAccountId: request.auth.emailAccountId,
        spaceId: params.get("spaceId") || undefined,
        marker: params.get("marker") || undefined,
        logger: request.logger,
      });
      return NextResponse.json(result, {
        headers: { "Cache-Control": "private, no-store" },
      });
    } catch (error) {
      request.logger.warn("Could not list Raven Drive recycle bin", {
        errorName: error instanceof Error ? error.name : typeof error,
      });
      return NextResponse.json(
        { error: "Could not load the recycle bin." },
        { status: 502 },
      );
    }
  },
);
