"use server";

import { signOutDeviceBody } from "@/utils/actions/devices.validation";
import { actionClientUser } from "@/utils/actions/safe-action";
import { signOutDevice, signOutOtherDevices } from "@/utils/devices/sessions";

export const signOutDeviceAction = actionClientUser
  .metadata({ name: "signOutDevice" })
  .inputSchema(signOutDeviceBody)
  .action(async ({ ctx: { userId, session }, parsedInput: { sessionId } }) => {
    await signOutDevice({
      userId,
      sessionId,
      currentSessionId: session.session.id,
    });
  });

export const signOutOtherDevicesAction = actionClientUser
  .metadata({ name: "signOutOtherDevices" })
  .action(async ({ ctx: { userId, session } }) =>
    signOutOtherDevices({ userId, currentSessionId: session.session.id }),
  );
