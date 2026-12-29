import { NextResponse } from "next/server";
import { withEmailAccount } from "@/utils/middleware";
import { listRavenDriveSpaces } from "@/utils/mcp/drive-screen";
import { getCollaboraConfig } from "@/utils/collabora/config";
import { shareExpiryOptions } from "@/utils/mcp/drive-shares";

export type GetRavenDriveSpacesResponse = Awaited<
  ReturnType<typeof listRavenDriveSpaces>
> & {
  share: ReturnType<typeof shareExpiryOptions>;
  editor: boolean;
};

export const GET = withEmailAccount(
  "user/raven-drive/spaces",
  async (request) => {
    try {
      const result = await listRavenDriveSpaces({
        userId: request.auth.userId,
        emailAccountId: request.auth.emailAccountId,
        logger: request.logger,
      });
      return NextResponse.json(
        {
          ...result,
          share: shareExpiryOptions(),
          editor: Boolean(getCollaboraConfig()),
        } satisfies GetRavenDriveSpacesResponse,
        { headers: { "Cache-Control": "private, no-store" } },
      );
    } catch (error) {
      request.logger.warn("Could not list Raven Drive spaces", {
        errorName: error instanceof Error ? error.name : typeof error,
      });
      return NextResponse.json(
        { error: "Could not load Raven Drive spaces." },
        { status: 502 },
      );
    }
  },
);
