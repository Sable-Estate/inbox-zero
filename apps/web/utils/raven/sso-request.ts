import { createHmac } from "node:crypto";
import { secureCompare } from "@/utils/crypto-compare";
import { readRequestBytes } from "@/utils/request-body";

// Far above any real assertion; a larger body is refused before it is buffered.
const MAX_BODY_BYTES = 16 * 1024;

// Size and signature are checked before any database read, and the signature
// covers the raw body exactly as sent.
export async function readSignedRavenBody(
  request: Request,
  secret: string,
): Promise<string | null> {
  const bytes = await readRequestBytes(request, MAX_BODY_BYTES);
  if (!bytes) return null;
  const expected = createHmac("sha256", secret)
    .update(bytes)
    .digest("base64url");
  if (!secureCompare(request.headers.get("x-raven-signature"), expected))
    return null;
  return Buffer.from(bytes).toString();
}
