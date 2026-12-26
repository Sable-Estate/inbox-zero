import type { GenericEndpointContext } from "better-auth";
import {
  isRavenDriveChoiceOff,
  RAVEN_DRIVE_CHOICE_COOKIE,
} from "@/utils/raven-drive-choice";

/** The fields the new user row must be written with, read before the insert. */
export function takeRavenDriveChoice(
  ctx: GenericEndpointContext | null | undefined,
): { ravenDriveEnabled: false } | null {
  if (!ctx?.getCookie) return null;
  return isRavenDriveChoiceOff(ctx.getCookie(RAVEN_DRIVE_CHOICE_COOKIE))
    ? { ravenDriveEnabled: false }
    : null;
}

/**
 * Removed once the row is written, not before: a failed insert then keeps the
 * choice for the retry, and a later sign-up on the same browser starts from on.
 */
export function clearRavenDriveChoice(
  ctx: GenericEndpointContext | null | undefined,
) {
  if (ctx?.getCookie?.(RAVEN_DRIVE_CHOICE_COOKIE) === undefined) return;
  // Same attributes the cookie was set with, so the removal also lands on the
  // cross-site POST that company sign-in and Apple answer with.
  ctx.setCookie(RAVEN_DRIVE_CHOICE_COOKIE, "", {
    maxAge: 0,
    path: "/",
    ...(ctx.context?.baseURL?.startsWith("https://")
      ? { sameSite: "none", secure: true }
      : {}),
  });
}
