/** The address as the browser reads it, only when it is an http or https address. */
export function webAddress(address: string | null | undefined) {
  if (!address) return null;
  try {
    const url = new URL(address);
    return url.protocol === "http:" || url.protocol === "https:"
      ? url.href
      : null;
  } catch {
    return null;
  }
}
