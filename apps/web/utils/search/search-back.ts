/**
 * The address a mail was opened from, only when it is a search page of this
 * app; anything else is dropped rather than followed.
 */
export function searchBackAddress(value: string | null): string | null {
  if (!value?.startsWith("/") || value.startsWith("//")) return null;
  if (value.includes("\\")) return null;
  const path = value.split(/[?#]/)[0];
  if (!/^\/[^/]+\/search$/.test(path)) return null;
  return value;
}
