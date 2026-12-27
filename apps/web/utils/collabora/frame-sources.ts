/**
 * The addresses a page may embed for the editor: exactly its own address, and
 * local pages in development. Plain code with no imports, because the Next
 * config loads it before the app's path aliases exist.
 */
export function collaboraFrameSources(
  publicUrl: string | undefined,
  isDevelopment: boolean,
) {
  if (!publicUrl?.trim()) return [];
  try {
    const origin = new URL(publicUrl.trim()).origin;
    return [origin, ...(isDevelopment ? ["http://localhost:*"] : [])];
  } catch {
    return [];
  }
}
