import { env } from "@/env";
import { SOURCE_REPOSITORY_URL } from "@/utils/source-repository";

export const BRAND_NAME = env.NEXT_PUBLIC_BRAND_NAME;
export const BRAND_LOGO_URL = env.NEXT_PUBLIC_BRAND_LOGO_URL?.trim();
export const BRAND_ICON_URL =
  env.NEXT_PUBLIC_BRAND_ICON_URL?.trim() || "/icon.png";
export const BRAND_URL = env.NEXT_PUBLIC_BASE_URL;
export const SUPPORT_EMAIL = env.NEXT_PUBLIC_SUPPORT_EMAIL;

/** The name this product shipped under; existing labels and folders keep it. */
export const LEGACY_BRAND_NAME = "Inbox Zero";

/** The default notification sender this product shipped under; mail already
 * sent from it stays recognised as an application sender. */
export const LEGACY_RESEND_FROM_EMAIL =
  "Inbox Zero <updates@transactional.getinboxzero.com>";

export const OPEN_SOURCE_NOTICES_URL = `${SOURCE_REPOSITORY_URL}/blob/raven-elite-a/LICENSE`;

// The brand kit only ships the legacy assets, so a deployment under our own
// name hides it.
export const HAS_BRAND_KIT =
  BRAND_NAME === LEGACY_BRAND_NAME && !BRAND_LOGO_URL;

export function getBrandTitle(pageTitle: string) {
  return `${BRAND_NAME} | ${pageTitle}`;
}

export function getPossessiveBrandName() {
  return BRAND_NAME.endsWith("s") ? `${BRAND_NAME}'` : `${BRAND_NAME}'s`;
}

export function toAbsoluteUrl(urlOrPath: string) {
  return new URL(urlOrPath, env.NEXT_PUBLIC_BASE_URL).toString();
}
