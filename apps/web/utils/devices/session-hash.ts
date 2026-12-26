import { createHash } from "node:crypto";

export function hashSessionToken(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

// The cookie holds `<secret>.<signature>`; the secret is what the Session row keeps.
export function getSessionTokenFromCookieValue(value: string | undefined) {
  if (!value) return null;
  const decoded = safeDecode(value);
  const token = decoded.split(".")[0];
  return token || null;
}

function safeDecode(value: string) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}
