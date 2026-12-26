"use server";

import { after } from "next/server";
import { actionClientUser } from "@/utils/actions/safe-action";
import { updateRavenDrivePreferenceBody } from "@/utils/actions/drive-preference.validation";
import { provisionDriveForUser } from "@/utils/mcp/drive-provisioning";
import prisma from "@/utils/prisma";
import { getPdsConfig } from "@/utils/mcp/pds";
import { SafeError } from "@/utils/error";

export const updateRavenDrivePreferenceAction = actionClientUser
  .metadata({ name: "updateRavenDrivePreference" })
  .inputSchema(updateRavenDrivePreferenceBody)
  .action(async ({ ctx: { userId, logger }, parsedInput: { enabled } }) => {
    if (enabled) await assertDriveCanBeEnabled(userId);
    await prisma.user.update({
      where: { id: userId },
      // Turning on starts a fresh attempt, so an old failure isn't shown as the result.
      data: enabled
        ? { ravenDriveEnabled: true, driveProvisioningAttemptedAt: null }
        : { ravenDriveEnabled: false },
    });
    if (enabled) {
      after(() =>
        provisionDriveForUser({ userId, logger }).then(() => undefined),
      );
    }
    return { enabled };
  });

async function assertDriveCanBeEnabled(userId: string) {
  if (!getPdsConfig()) throw new SafeError("Raven Drive is not available.");
  const person = await prisma.user.findUnique({
    where: { id: userId },
    select: { driveLinkEndedAt: true },
  });
  if (person?.driveLinkEndedAt)
    throw new SafeError("Ask your administrator to turn on Raven Drive.");
}
