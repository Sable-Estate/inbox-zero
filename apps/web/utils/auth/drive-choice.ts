import type { GenericEndpointContext } from "better-auth";
import {
  isRavenDriveChoiceOff,
  RAVEN_DRIVE_CHOICE_COOKIE,
} from "@/utils/raven-drive-choice";

/**
 * Read once when a user is created: returns the fields the new row must be
 * written with, and removes the cookie so a later sign-up on the same browser
 * starts from "on".
 */
export function takeRavenDriveChoice(
  ctx: GenericEndpointContext | null | undefined,
): { ravenDriveEnabled: false } | null {
  if (!ctx?.getCookie) return null;
  const off = isRavenDriveChoiceOff(ctx.getCookie(RAVEN_DRIVE_CHOICE_COOKIE));
  if (ctx.getCookie(RAVEN_DRIVE_CHOICE_COOKIE) !== undefined) {
    ctx.setCookie(RAVEN_DRIVE_CHOICE_COOKIE, "", { maxAge: 0, path: "/" });
  }
  return off ? { ravenDriveEnabled: false } : null;
}
