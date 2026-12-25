"use server";

import { after } from "next/server";
import { actionClientUser } from "@/utils/actions/safe-action";
import { updateRavenDrivePreferenceBody } from "@/utils/actions/drive-preference.validation";
import { provisionDriveForUser } from "@/utils/mcp/drive-provisioning";
import prisma from "@/utils/prisma";

export const updateRavenDrivePreferenceAction = actionClientUser
  .metadata({ name: "updateRavenDrivePreference" })
  .inputSchema(updateRavenDrivePreferenceBody)
  .action(async ({ ctx: { userId, logger }, parsedInput: { enabled } }) => {
    await prisma.user.update({
      where: { id: userId },
      data: { ravenDriveEnabled: enabled },
    });
    if (enabled) {
      after(() =>
        provisionDriveForUser({ userId, logger }).then(() => undefined),
      );
    }
    return { enabled };
  });
