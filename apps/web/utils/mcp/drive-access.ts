import prisma from "@/utils/prisma";
import { assertDriveLinkActive } from "@/utils/mcp/drive-link";

export const DRIVE_OFF_MESSAGE = "Raven Drive can be added in settings.";
export const DRIVE_SETUP_MESSAGE =
  "Raven Drive is being set up. Try again in a minute.";
export const DRIVE_NOT_LINKED_MESSAGE =
  "No Raven Drive is linked yet. Turn Raven Drive off and on in Settings to set it up. If that doesn't help, ask your administrator.";
export const DRIVE_SAVE_FAILED_MESSAGE =
  "Raven Drive could not be set up for this mailbox. Try again later or ask your administrator.";
export const DRIVE_LINK_ENDED_MESSAGE =
  "Raven Drive is not available for this person. Ask an admin to add them back.";

const STALE_CLAIM_MS = 10 * 60_000;

export async function getRavenDriveStatus(userId: string) {
  const person = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      pdsUserId: true,
      ravenDriveEnabled: true,
      driveLinkEndedAt: true,
      driveProvisioningAt: true,
      driveProvisioningAttemptedAt: true,
      _count: { select: { emailAccounts: true } },
    },
  });
  if (!person?.ravenDriveEnabled) return "off" as const;
  if (person.pdsUserId) return "ready" as const;
  return getUnlinkedDriveStatus({
    ...person,
    mailboxCount: person._count.emailAccounts,
  });
}

/** The one rule for a person who has no linked drive. */
export function getUnlinkedDriveStatus({
  driveLinkEndedAt,
  driveProvisioningAt,
  driveProvisioningAttemptedAt,
  mailboxCount,
}: {
  driveLinkEndedAt: Date | null;
  driveProvisioningAt: Date | null;
  driveProvisioningAttemptedAt: Date | null;
  mailboxCount: number;
}) {
  if (driveLinkEndedAt) return "link-ended" as const;
  if (
    driveProvisioningAt &&
    Date.now() - driveProvisioningAt.getTime() < STALE_CLAIM_MS
  )
    return "setting-up" as const;
  if (!driveProvisioningAttemptedAt && mailboxCount > 0)
    return "setting-up" as const;
  return "not-linked" as const;
}

export function getUnlinkedDriveMessage(
  status: "link-ended" | "setting-up" | "not-linked",
) {
  if (status === "link-ended") return DRIVE_LINK_ENDED_MESSAGE;
  if (status === "setting-up") return DRIVE_SETUP_MESSAGE;
  return DRIVE_NOT_LINKED_MESSAGE;
}

export async function assertRavenDriveEnabled(userId: string) {
  await assertDriveLinkActive(userId);
  if ((await getRavenDriveStatus(userId)) === "off")
    throw new Error(DRIVE_OFF_MESSAGE);
}
