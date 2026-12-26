import { NextResponse } from "next/server";
import { withAuth } from "@/utils/middleware";
import { getPdsConfig } from "@/utils/mcp/pds";
import { canUseSharedDriveKey } from "@/utils/mcp/save-to-drive";
import prisma from "@/utils/prisma";

export type RavenDrivePreferenceResponse = Awaited<
  ReturnType<typeof getPreference>
>;

const STALE_CLAIM_MS = 10 * 60_000;

export const GET = withAuth("user/raven-drive/preference", async (request) =>
  NextResponse.json(await getPreference(request.auth.userId), {
    headers: { "Cache-Control": "private, no-store" },
  }),
);

// "unavailable": setting up can't succeed on its own (no organization, shared
// key, no match, failed), so the row asks the person to ask an administrator.
async function getPreference(userId: string) {
  if (!getPdsConfig()) return { configured: false as const };

  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      ravenDriveEnabled: true,
      pdsUserId: true,
      driveLinkEndedAt: true,
      driveProvisioningAt: true,
      driveProvisioningAttemptedAt: true,
      emailAccounts: {
        select: { email: true },
        orderBy: { createdAt: "asc" },
        take: 1,
      },
    },
  });

  return { configured: true as const, status: getStatus(user) };
}

function getStatus(
  user: {
    ravenDriveEnabled: boolean;
    pdsUserId: string | null;
    driveLinkEndedAt: Date | null;
    driveProvisioningAt: Date | null;
    driveProvisioningAttemptedAt: Date | null;
    emailAccounts: { email: string }[];
  } | null,
) {
  if (!user) return "off" as const;
  if (user.driveLinkEndedAt) return "link-ended" as const;
  if (!user.ravenDriveEnabled) return "off" as const;
  if (user.pdsUserId) return "ready" as const;
  if (
    user.emailAccounts.length === 0 ||
    canUseSharedDriveKey(user.emailAccounts[0].email)
  )
    return "unavailable" as const;

  const running =
    user.driveProvisioningAt &&
    Date.now() - user.driveProvisioningAt.getTime() < STALE_CLAIM_MS;
  if (user.driveProvisioningAttemptedAt && !running)
    return "unavailable" as const;
  return "setting-up" as const;
}
