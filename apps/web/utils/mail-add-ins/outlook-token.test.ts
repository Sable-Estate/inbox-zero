import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  SignJWT,
  createLocalJWKSet,
  exportJWK,
  generateKeyPair,
  type JWTPayload,
} from "jose";
import { verifyOutlookAddInToken } from "./outlook-token";

const settings = vi.hoisted(() => ({
  NEXT_PUBLIC_BASE_URL: "https://app.example.com",
  MICROSOFT_ADDIN_CLIENT_ID: "11111111-2222-3333-4444-555555555555",
  MICROSOFT_TENANT_ID: "common",
}));

vi.mock("@/env", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/env")>();
  return {
    ...original,
    env: new Proxy(original.env, {
      get: (target, key) =>
        key in settings
          ? settings[key as keyof typeof settings]
          : Reflect.get(target, key),
    }),
  };
});

const TENANT = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const CLIENT = "11111111-2222-3333-4444-555555555555";

let signingKey: CryptoKey;
let otherKey: CryptoKey;
let keys: ReturnType<typeof createLocalJWKSet>;

beforeAll(async () => {
  const pair = await generateKeyPair("RS256");
  const other = await generateKeyPair("RS256");
  signingKey = pair.privateKey;
  otherKey = other.privateKey;
  keys = createLocalJWKSet({
    keys: [{ ...(await exportJWK(pair.publicKey)), alg: "RS256", kid: "k1" }],
  });
});

beforeEach(() => {
  settings.MICROSOFT_ADDIN_CLIENT_ID = CLIENT;
  settings.MICROSOFT_TENANT_ID = "common";
});

describe("verifyOutlookAddInToken", () => {
  it("accepts a good v2 token and returns the object id", async () => {
    expect(await verify(await sign({}))).toEqual({ oid: "object-1" });
  });

  it("accepts the application id uri as audience and a v1 issuer", async () => {
    const token = await sign({
      aud: `api://app.example.com/${CLIENT}`,
      iss: `https://sts.windows.net/${TENANT}/`,
    });
    expect(await verify(token)).toEqual({ oid: "object-1" });
  });

  it("refuses a token signed with another key", async () => {
    expect(await verify(await sign({}, otherKey))).toBeNull();
  });

  it("refuses a token for another audience", async () => {
    expect(await verify(await sign({ aud: "someone-else" }))).toBeNull();
  });

  it("refuses an issuer that does not match the tenant claim", async () => {
    const token = await sign({
      iss: "https://login.microsoftonline.com/99999999-0000-0000-0000-000000000000/v2.0",
    });
    expect(await verify(token)).toBeNull();
  });

  it("refuses another tenant when one tenant is configured", async () => {
    settings.MICROSOFT_TENANT_ID = "99999999-0000-0000-0000-000000000000";
    expect(await verify(await sign({}))).toBeNull();
  });

  it("accepts the configured tenant", async () => {
    settings.MICROSOFT_TENANT_ID = TENANT;
    expect(await verify(await sign({}))).toEqual({ oid: "object-1" });
  });

  it("refuses an expired token", async () => {
    const past = Math.floor(Date.now() / 1000) - 3600;
    expect(await verify(await sign({ exp: past, iat: past - 60 }))).toBeNull();
  });

  it("refuses a token without the access_as_user scope", async () => {
    expect(await verify(await sign({ scp: "other_scope" }))).toBeNull();
    expect(await verify(await sign({ scp: undefined }))).toBeNull();
  });

  it("refuses a token without an object id", async () => {
    expect(await verify(await sign({ oid: undefined }))).toBeNull();
  });

  it("refuses everything when the add-in is not configured", async () => {
    settings.MICROSOFT_ADDIN_CLIENT_ID = undefined as never;
    expect(await verify(await sign({}))).toBeNull();
  });

  it("refuses text that is not a token", async () => {
    expect(await verify("not-a-token")).toBeNull();
    expect(await verify("")).toBeNull();
  });
});

function verify(token: string) {
  return verifyOutlookAddInToken(token, keys);
}

function sign(claims: Record<string, unknown>, key = signingKey) {
  const payload: JWTPayload = {
    aud: CLIENT,
    iss: `https://login.microsoftonline.com/${TENANT}/v2.0`,
    tid: TENANT,
    oid: "object-1",
    scp: "access_as_user",
    ...claims,
  };
  for (const [name, value] of Object.entries(payload)) {
    if (value === undefined) delete payload[name];
  }
  return new SignJWT(payload)
    .setProtectedHeader({ alg: "RS256", kid: "k1" })
    .setIssuedAt(payload.iat)
    .setExpirationTime(payload.exp ?? "10m")
    .sign(key);
}
