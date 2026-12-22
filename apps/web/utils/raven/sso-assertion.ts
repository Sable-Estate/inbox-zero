import { createHmac, timingSafeEqual } from "node:crypto";

const ASSERTION_TTL_MS = 5 * 60 * 1000;

type SharedPerson = { personId: string; email: string; name: string | null };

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

export function createRavenAssertion({
  user,
  secret,
  now = new Date(),
}: {
  user: { id: string; email: string; name?: string | null };
  secret: string;
  now?: Date;
}) {
  const payload = Buffer.from(
    JSON.stringify({
      ...toSharedPerson(user),
      exp: now.getTime() + ASSERTION_TTL_MS,
    }),
  ).toString("base64url");
  return `${payload}.${sign(payload, secret)}`;
}

export function verifyRavenAssertion({
  token,
  secret,
  now = new Date(),
}: {
  token: string;
  secret: string;
  now?: Date;
}): SharedPerson | null {
  const [payload, signature, ...rest] = token.split(".");
  if (!payload || !signature || rest.length) return null;

  const expected = Buffer.from(sign(payload, secret));
  const actual = Buffer.from(signature);
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual))
    return null;

  try {
    const { personId, email, name, exp } = JSON.parse(
      Buffer.from(payload, "base64url").toString(),
    );
    if (typeof exp !== "number" || exp <= now.getTime()) return null;
    return { personId, email, name: name ?? null };
  } catch {
    return null;
  }
}

function sign(payload: string, secret: string) {
  return createHmac("sha256", secret).update(payload).digest("base64url");
}
