import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  createRavenAssertion,
  toSharedPerson,
  verifyRavenAssertion,
} from "./sso-assertion";

const secret = "test-secret-test-secret-test-secret-1234";
const user = { id: "user_1", email: "  Ada@Example.test ", name: "Ada" };
const now = new Date("2026-12-22T10:00:00Z");
const sid = "session_1";

function forge(claims: Record<string, unknown>, key = secret) {
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
  const sig = createHmac("sha256", key).update(payload).digest("base64url");
  return `${payload}.${sig}`;
}

const goodClaims = {
  iss: "raven-elite",
  aud: "raven",
  iat: 1_000,
  exp: Math.floor(now.getTime() / 1000) + 300,
  sid,
  personId: "user_1",
  email: "ada@example.test",
  name: "Ada",
};

describe("shared person record", () => {
  it("keys the person by the Elite user id and a normalized email", () => {
    expect(toSharedPerson(user)).toEqual({
      personId: "user_1",
      email: "ada@example.test",
      name: "Ada",
    });
  });
});

describe("raven sso assertion", () => {
  it("round-trips and carries iss, aud, iat, exp and sid", () => {
    const token = createRavenAssertion({ user, sid, secret, now });
    const claims = JSON.parse(
      Buffer.from(token.split(".")[0], "base64url").toString(),
    );
    expect(claims).toMatchObject({
      iss: "raven-elite",
      aud: "raven",
      sid,
      iat: Math.floor(now.getTime() / 1000),
      exp: Math.floor(now.getTime() / 1000) + 300,
    });
    expect(verifyRavenAssertion({ token, secret, now })).toEqual({
      personId: "user_1",
      email: "ada@example.test",
      name: "Ada",
      sid,
    });
  });

  it("rejects a token signed with another secret", () => {
    const token = createRavenAssertion({ user, sid, secret, now });
    expect(
      verifyRavenAssertion({ token, secret: `${secret}x`, now }),
    ).toBeNull();
  });

  it("rejects a tampered payload", () => {
    const token = createRavenAssertion({ user, sid, secret, now });
    const [, sig] = token.split(".");
    const forged = Buffer.from(
      JSON.stringify({ ...goodClaims, personId: "user_2" }),
    ).toString("base64url");
    expect(
      verifyRavenAssertion({ token: `${forged}.${sig}`, secret, now }),
    ).toBeNull();
  });

  it("rejects a wrong issuer or audience even when correctly signed", () => {
    for (const claims of [
      { ...goodClaims, iss: "other" },
      { ...goodClaims, aud: "other" },
      { ...goodClaims, iss: undefined },
      { ...goodClaims, aud: undefined },
    ]) {
      expect(
        verifyRavenAssertion({ token: forge(claims), secret, now }),
      ).toBeNull();
    }
  });

  it("rejects an expired token", () => {
    const token = createRavenAssertion({ user, sid, secret, now });
    const later = new Date(now.getTime() + 10 * 60 * 1000);
    expect(verifyRavenAssertion({ token, secret, now: later })).toBeNull();
  });

  it("can skip the expiry check for session-check only", () => {
    const token = createRavenAssertion({ user, sid, secret, now });
    const later = new Date(now.getTime() + 10 * 60 * 1000);
    expect(
      verifyRavenAssertion({ token, secret, now: later, ignoreExpiry: true })
        ?.sid,
    ).toBe(sid);
  });

  it("rejects a token without a session id", () => {
    expect(
      verifyRavenAssertion({
        token: forge({ ...goodClaims, sid: undefined }),
        secret,
        now,
      }),
    ).toBeNull();
  });

  it("rejects extra segments and malformed input", () => {
    const token = createRavenAssertion({ user, sid, secret, now });
    expect(
      verifyRavenAssertion({ token: `${token}.extra`, secret, now }),
    ).toBeNull();
    expect(verifyRavenAssertion({ token: "abc", secret, now })).toBeNull();
  });
});
