import { normalizeInternalPath } from "@/utils/path";

export const RAVEN_CONTINUE_PATH = "/raven/continue";

// Client-safe: the login pages and forms decide on `next` without server imports.
export function isRavenContinuePath(next: string | null | undefined): boolean {
  const normalized = normalizeInternalPath(next);
  if (!normalized) return false;
  return normalized.split(/[?#]/)[0] === RAVEN_CONTINUE_PATH;
}
