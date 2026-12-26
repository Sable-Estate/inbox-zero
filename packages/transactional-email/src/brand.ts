const trimOrEmpty = (value: string | undefined) => value?.trim() ?? "";

/**
 * Brand settings for the emails we send. This package is shipped on its own, so
 * it reads the same NEXT_PUBLIC_* settings the app uses instead of importing
 * from it.
 */
export const BRAND_NAME =
  trimOrEmpty(process.env.NEXT_PUBLIC_BRAND_NAME) || "Raven Elite";

export const BRAND_URL = trimOrEmpty(process.env.NEXT_PUBLIC_BASE_URL).replace(
  /\/$/,
  "",
);

export const BRAND_ICON_URL =
  trimOrEmpty(process.env.NEXT_PUBLIC_BRAND_ICON_URL) ||
  (BRAND_URL ? `${BRAND_URL}/icon.png` : "/icon.png");
