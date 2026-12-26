export const RAVEN_DRIVE_CHOICE_COOKIE = "raven_drive_choice";
export const RAVEN_DRIVE_CHOICE_MAX_AGE_SECONDS = 15 * 60;
export const RAVEN_DRIVE_CHOICE_OFF = "off";

// Only an exact "off" turns the drive off; a missing, old or strange value means on.
export function isRavenDriveChoiceOff(value: string | null | undefined) {
  return value === RAVEN_DRIVE_CHOICE_OFF;
}

// "On" sets nothing and removes an old cookie. HttpOnly is not needed: the
// cookie holds "off" and nothing else.
export function buildRavenDriveChoiceCookie(
  enabled: boolean,
  { secure }: { secure: boolean },
) {
  // Company sign-in and Apple answer with a cross-site POST, which only
  // carries SameSite=None cookies, and browsers accept those only when secure.
  const attributes = secure
    ? ["Path=/", "SameSite=None", "Secure"]
    : ["Path=/", "SameSite=Lax"];
  return enabled
    ? [`${RAVEN_DRIVE_CHOICE_COOKIE}=`, ...attributes, "Max-Age=0"].join("; ")
    : [
        `${RAVEN_DRIVE_CHOICE_COOKIE}=${RAVEN_DRIVE_CHOICE_OFF}`,
        ...attributes,
        `Max-Age=${RAVEN_DRIVE_CHOICE_MAX_AGE_SECONDS}`,
      ].join("; ");
}

export function writeRavenDriveChoiceCookie(enabled: boolean) {
  document.cookie = buildRavenDriveChoiceCookie(enabled, {
    secure: window.location.protocol === "https:",
  });
}
