import { NextResponse } from "next/server";
import { withEmailAccount } from "@/utils/middleware";
import { listDriveShares } from "@/utils/mcp/drive-shares";

export const GET = withEmailAccount(
  "user/raven-drive/shares",
  async (request) => {
    const params = request.nextUrl.searchParams;
    const itemId = params.get("itemId");
    if (!itemId)
      return NextResponse.json(
        { error: "File or folder is required." },
        { status: 400 },
      );
    try {
      const links = await listDriveShares({
        userId: request.auth.userId,
        emailAccountId: request.auth.emailAccountId,
        spaceId: params.get("spaceId") || undefined,
        itemId,
        logger: request.logger,
      });
      return NextResponse.json(
        { links },
        { headers: { "Cache-Control": "private, no-store" } },
      );
    } catch (error) {
      request.logger.warn("Could not list Raven Drive links", {
        errorName: error instanceof Error ? error.name : typeof error,
      });
      return NextResponse.json(
        { error: "Could not load sharing details." },
        { status: 502 },
      );
    }
  },
);
