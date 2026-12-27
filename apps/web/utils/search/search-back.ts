/**
 * The address a mail was opened from, only when it is a search page of this
 * app; anything else is dropped rather than followed.
 */
export function searchBackAddress(value: string | null): string | null {
  if (!value?.startsWith("/") || value.startsWith("//")) return null;
  if (value.includes("\\") || hasControlCharacter(value)) return null;
  const path = value.split(/[?#]/)[0];
  if (!/^\/[\w-]+\/search$/.test(path)) return null;
  return value;
}

function hasControlCharacter(value: string) {
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}
