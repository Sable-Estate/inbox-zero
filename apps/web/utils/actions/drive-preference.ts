"use server";

import { after } from "next/server";
import { actionClientUser } from "@/utils/actions/safe-action";
import { updateRavenDrivePreferenceBody } from "@/utils/actions/drive-preference.validation";
import { provisionDriveForUser } from "@/utils/mcp/drive-provisioning";
import prisma from "@/utils/prisma";
import { getPdsConfig } from "@/utils/mcp/pds";
import { SafeError } from "@/utils/error";
import { getRavenDriveStatus } from "@/utils/mcp/drive-access";
import type { Logger } from "@/utils/logger";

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
      after(() => provisionAfterTurningOn({ userId, logger }));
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

// The sweep's link-only claim may already be running; wait it out, then make
// the drive ourselves if it left none, or the "on" would create nothing.
async function provisionAfterTurningOn({
  userId,
  logger,
}: {
  userId: string;
  logger: Logger;
}) {
  const result = await provisionDriveForUser({ userId, logger });
  if (result.status !== "already-provisioning") return;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const status = await getRavenDriveStatus(userId);
    if (status !== "setting-up") {
      if (status === "not-linked")
        await provisionDriveForUser({ userId, logger });
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
}
