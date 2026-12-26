import { NextResponse } from "next/server";
import { withAuth } from "@/utils/middleware";
import { getPdsConfig } from "@/utils/mcp/pds";
import prisma from "@/utils/prisma";

export type RavenDrivePreferenceResponse = Awaited<
  ReturnType<typeof getPreference>
>;

export const GET = withAuth("user/raven-drive/preference", async (request) =>
  NextResponse.json(await getPreference(request.auth.userId), {
    headers: { "Cache-Control": "private, no-store" },
  }),
);

async function getPreference(userId: string) {
  if (!getPdsConfig()) return { configured: false as const };

  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      ravenDriveEnabled: true,
      pdsUserId: true,
      driveLinkEndedAt: true,
    },
  });

  return {
    configured: true as const,
    enabled: user?.ravenDriveEnabled ?? false,
    ready: Boolean(user?.pdsUserId),
    linkEnded: Boolean(user?.driveLinkEndedAt),
  };
}
