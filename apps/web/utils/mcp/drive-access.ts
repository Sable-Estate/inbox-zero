import prisma from "@/utils/prisma";
import { assertDriveLinkActive } from "@/utils/mcp/drive-link";

export const DRIVE_OFF_MESSAGE = "Raven Drive can be added in settings.";
export const DRIVE_SETUP_MESSAGE =
  "Raven Drive is being set up. Try again in a minute.";

export async function getRavenDriveStatus(userId: string) {
  const person = await prisma.user.findUnique({
    where: { id: userId },
    select: { pdsUserId: true, ravenDriveEnabled: true },
  });
  if (!person?.ravenDriveEnabled) return "off" as const;
  return person.pdsUserId ? ("ready" as const) : ("setting-up" as const);
}

export async function assertRavenDriveEnabled(userId: string) {
  await assertDriveLinkActive(userId);
  if ((await getRavenDriveStatus(userId)) === "off")
    throw new Error(DRIVE_OFF_MESSAGE);
}
