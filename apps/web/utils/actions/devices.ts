"use server";

import { signOutDeviceBody } from "@/utils/actions/devices.validation";
import { SafeError } from "@/utils/error";
import { actionClientUser } from "@/utils/actions/safe-action";
import { signOutDevice, signOutOtherDevices } from "@/utils/devices/sessions";

const deviceActionClient = actionClientUser.use(async ({ ctx, next }) => {
  if (ctx.session.session.emailOtp) {
    throw new SafeError(
      "Sign in with your connected provider to sign out other devices.",
    );
  }
  return next();
});

export const signOutDeviceAction = deviceActionClient
  .metadata({ name: "signOutDevice" })
  .inputSchema(signOutDeviceBody)
  .action(async ({ ctx: { userId, session }, parsedInput: { sessionId } }) => {
    await signOutDevice({
      userId,
      sessionId,
      currentSessionId: session.session.id,
    });
  });

export const signOutOtherDevicesAction = deviceActionClient
  .metadata({ name: "signOutOtherDevices" })
  .action(async ({ ctx: { userId, session } }) =>
    signOutOtherDevices({ userId, currentSessionId: session.session.id }),
  );
