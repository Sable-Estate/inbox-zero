import { env } from "@/env";

/** The one rule for whether sent mail from a mailbox carries a tracking picture. */
export function isSentMessageOpenTrackingOn({
  chosen,
  userEmail,
}: {
  chosen: boolean | null | undefined;
  userEmail: string | null | undefined;
}): boolean {
  if (typeof chosen === "boolean") return chosen;
  if (typeof userEmail !== "string") return false;

  const setting = env.OPEN_TRACKING_DEFAULT_ON_USERS;
  if (typeof setting !== "string") return false;

  const user = userEmail.trim().toLowerCase();
  if (!user) return false;

  return setting
    .split(",")
    .some((entry) => entry.trim().toLowerCase() === user);
}
