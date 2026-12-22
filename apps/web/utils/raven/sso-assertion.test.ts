import { describe, expect, it } from "vitest";
import {
  createRavenAssertion,
  toSharedPerson,
  verifyRavenAssertion,
} from "./sso-assertion";

const secret = "test-secret-test-secret-test-secret-1234";
const user = { id: "user_1", email: "  Ada@Example.test ", name: "Ada" };
const now = new Date("2026-12-22T10:00:00Z");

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
  it("round-trips for the same secret", () => {
    const token = createRavenAssertion({ user, secret, now });
    expect(verifyRavenAssertion({ token, secret, now })).toEqual({
      personId: "user_1",
      email: "ada@example.test",
      name: "Ada",
    });
  });

  it("rejects a token signed with another secret", () => {
    const token = createRavenAssertion({ user, secret, now });
    expect(
      verifyRavenAssertion({ token, secret: `${secret}x`, now }),
    ).toBeNull();
  });

  it("rejects a tampered payload", () => {
    const token = createRavenAssertion({ user, secret, now });
    const [, sig] = token.split(".");
    const forged = Buffer.from(
      JSON.stringify({ personId: "user_2", email: "x@y.test", exp: 9e12 }),
    ).toString("base64url");
    expect(
      verifyRavenAssertion({ token: `${forged}.${sig}`, secret, now }),
    ).toBeNull();
  });

  it("rejects an expired token", () => {
    const token = createRavenAssertion({ user, secret, now });
    const later = new Date(now.getTime() + 10 * 60 * 1000);
    expect(verifyRavenAssertion({ token, secret, now: later })).toBeNull();
  });

  it("rejects malformed input", () => {
    expect(verifyRavenAssertion({ token: "abc", secret, now })).toBeNull();
  });
});
