import { createHmac, timingSafeEqual } from "node:crypto";

const ASSERTION_TTL_MS = 5 * 60 * 1000;
const ISSUER = "raven-elite";
const AUDIENCE = "raven";

type SharedPerson = { personId: string; email: string; name: string | null };

// Only accounts that prove who the person is: a connected Google or Microsoft
// account whose own address is the person's sign-in address.
export type RavenIdentity =
  | { provider: "google"; subject: string; tenant: "" }
  | { provider: "microsoft"; subject: string; tenant: string };

// Elite's user id is the shared person id; Raven looks people up by it.
export function toSharedPerson(user: {
  id: string;
  email: string;
  name?: string | null;
}): SharedPerson {
  return {
    personId: user.id,
    email: user.email.trim().toLowerCase(),
    name: user.name ?? null,
  };
}

// `sid` is the better-auth Session.id (never the secret session token).
// With `identities` the assertion carries the browser hand-off claims
// (emailVerified and identities); without them it stays the page assertion.
export function createRavenAssertion({
  user,
  sid,
  secret,
  now = new Date(),
  identities,
}: {
  user: { id: string; email: string; name?: string | null };
  sid: string;
  secret: string;
  now?: Date;
  identities?: RavenIdentity[];
}) {
  const iat = Math.floor(now.getTime() / 1000);
  const payload = Buffer.from(
    JSON.stringify({
      iss: ISSUER,
      aud: AUDIENCE,
      iat,
      exp: iat + ASSERTION_TTL_MS / 1000,
      sid,
      ...toSharedPerson(user),
      ...(identities ? { emailVerified: true, identities } : {}),
    }),
  ).toString("base64url");
  return `${payload}.${sign(payload, secret)}`;
}

// ignoreExpiry is only for session-check, which asks whether the Elite session
// behind an older assertion is still alive; the signature is still required.
export function verifyRavenAssertion({
  token,
  secret,
  now = new Date(),
  ignoreExpiry = false,
}: {
  token: string;
  secret: string;
  now?: Date;
  ignoreExpiry?: boolean;
}): (SharedPerson & { sid: string }) | null {
  const [payload, signature, ...rest] = token.split(".");
  if (!payload || !signature || rest.length) return null;

  const expected = Buffer.from(sign(payload, secret));
  const actual = Buffer.from(signature);
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual))
    return null;

  try {
    const { iss, aud, exp, sid, personId, email, name } = JSON.parse(
      Buffer.from(payload, "base64url").toString(),
    );
    if (iss !== ISSUER || aud !== AUDIENCE) return null;
    if (typeof sid !== "string" || !sid) return null;
    if (typeof exp !== "number") return null;
    if (!ignoreExpiry && exp * 1000 <= now.getTime()) return null;
    return { personId, email, name: name ?? null, sid };
  } catch {
    return null;
  }
}

function sign(payload: string, secret: string) {
  return createHmac("sha256", secret).update(payload).digest("base64url");
}
