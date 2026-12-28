import { createHash, createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import fixture from "./sso-contract.fixture.json";
import { createRavenAssertion } from "./sso-assertion";

const identitySchema = z.discriminatedUnion("provider", [
  z.strictObject({
    provider: z.literal("google"),
    subject: z.string().min(1),
    tenant: z.literal(""),
  }),
  z.strictObject({
    provider: z.literal("microsoft"),
    subject: z.string().min(1),
    tenant: z.string().min(1),
  }),
]);

const claimsSchema = z.strictObject({
  iss: z.literal("raven-elite"),
  aud: z.literal("raven"),
  iat: z.number().int(),
  exp: z.number().int(),
  sid: z.string().min(1),
  personId: z.string().min(1),
  email: z.string().min(1),
  name: z.string().nullable(),
  emailVerified: z.literal(true),
  identities: z.array(identitySchema).max(20),
});

const fixtureSchema = z.strictObject({
  secret: z
    .string()
    .regex(/^YOUR_[A-Z0-9_]+$/u)
    .min(32),
  now: z.number().int(),
  token: z.strictObject({
    body: z.string().min(1),
    signature: z.string().min(1),
  }),
  signOut: z.strictObject({
    body: z.string().min(1),
    signature: z.string().min(1),
  }),
  assertion: z.string().min(1),
  claims: claimsSchema,
});

const hmac = (text: string, secret: string) =>
  createHmac("sha256", secret).update(text).digest("base64url");

describe("raven sso contract fixture", () => {
  it("matches the strict agreed shape", () => {
    expect(fixtureSchema.safeParse(fixture).success).toBe(true);
  });

  it("refuses a missing or extra top-level key", () => {
    for (const key of Object.keys(fixture)) {
      const missing = { ...fixture } as Record<string, unknown>;
      delete missing[key];
      expect(fixtureSchema.safeParse(missing).success).toBe(false);
    }
    expect(fixtureSchema.safeParse({ ...fixture, extra: 1 }).success).toBe(
      false,
    );
  });

  it("refuses a missing or extra claim key", () => {
    for (const key of Object.keys(fixture.claims)) {
      const claims = { ...fixture.claims } as Record<string, unknown>;
      delete claims[key];
      expect(fixtureSchema.safeParse({ ...fixture, claims }).success).toBe(
        false,
      );
    }
    expect(
      fixtureSchema.safeParse({
        ...fixture,
        claims: { ...fixture.claims, extra: 1 },
      }).success,
    ).toBe(false);
  });

  it("keeps now, iat and exp in whole seconds with a 5 minute life", () => {
    expect(fixture.now).toBe(fixture.claims.iat);
    expect(fixture.claims.exp).toBe(fixture.claims.iat + 300);
  });

  it("recomputes both signatures from the secret over the exact raw body", () => {
    expect(hmac(fixture.token.body, fixture.secret)).toBe(
      fixture.token.signature,
    );
    expect(hmac(fixture.signOut.body, fixture.secret)).toBe(
      fixture.signOut.signature,
    );
    expect(JSON.parse(fixture.signOut.body)).toEqual({
      assertion: fixture.assertion,
    });
  });

  it("carries a code and verifier of the agreed forms", () => {
    const body = JSON.parse(fixture.token.body);
    expect(body.code).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    expect(body.code_verifier).toMatch(/^[A-Za-z0-9._~-]{43,128}$/u);
    const challenge = createHash("sha256")
      .update(body.code_verifier)
      .digest("base64url");
    expect(challenge).toMatch(/^[A-Za-z0-9_-]{43}$/u);
  });

  it("recomputes the assertion from the claims and the secret", () => {
    const payload = Buffer.from(JSON.stringify(fixture.claims)).toString(
      "base64url",
    );
    expect(`${payload}.${hmac(payload, fixture.secret)}`).toBe(
      fixture.assertion,
    );
  });

  it("equals what the code makes at now, with one Google and one Microsoft identity", () => {
    expect(fixture.claims.identities).toHaveLength(2);
    expect(fixture.claims.identities.map((i) => i.provider)).toEqual([
      "google",
      "microsoft",
    ]);
    const assertion = createRavenAssertion({
      user: {
        id: fixture.claims.personId,
        email: fixture.claims.email,
        name: fixture.claims.name,
      },
      sid: fixture.claims.sid,
      secret: fixture.secret,
      now: new Date(fixture.now * 1000),
      identities: fixture.claims.identities,
    });
    expect(assertion).toBe(fixture.assertion);
  });
});
