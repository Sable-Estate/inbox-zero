import type { GenericEndpointContext } from "better-auth";
import { getAuthProviderFromContext } from "@/utils/analytics/auth-funnel.server";
import { describeDevice } from "@/utils/devices/describe-device";
import {
  getSignInMethod,
  recordSignInEvent,
} from "@/utils/devices/sign-in-log";

type SessionRow = {
  userId: string;
  expiresAt: Date;
  ipAddress?: string | null;
  userAgent?: string | null;
  emailOtp?: boolean | null;
};

type HookContext = Pick<GenericEndpointContext, "params" | "path"> | null;

export async function logSessionCreated(
  session: SessionRow,
  context: HookContext,
) {
  const method = getSignInMethod({
    provider: getAuthProviderFromContext(context),
    emailOtp: Boolean(session.emailOtp),
    hasRequestContext: Boolean(context?.path),
  });
  // The Mac app signs in the same way as the phone app, but is not a phone.
  const isMacApp = describeDevice(session.userAgent).kind === "mac-app";

  await recordSignInEvent({
    userId: session.userId,
    event: "SIGNED_IN",
    method: method === "PHONE_APP" && isMacApp ? "MAC_APP" : method,
    ipAddress: session.ipAddress,
    userAgent: session.userAgent,
  });
}

// A session that ran out is removed too, but nothing was done: no row.
export async function logSessionEnded(session: SessionRow) {
  if (session.expiresAt.getTime() <= Date.now()) return;

  await recordSignInEvent({
    userId: session.userId,
    event: "SIGNED_OUT",
    ipAddress: session.ipAddress,
    userAgent: session.userAgent,
  });
}
