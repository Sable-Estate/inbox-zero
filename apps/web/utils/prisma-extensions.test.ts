import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/env", () => ({
  env: {
    NODE_ENV: "test",
    EMAIL_ENCRYPT_SECRET: "test-secret-key-for-encryption-testing",
    EMAIL_ENCRYPT_SALT: "test-salt-for-encryption",
  },
}));

vi.mock("@/generated/prisma/client", () => ({
  Prisma: {
    defineExtension: (fn: unknown) => fn,
  },
}));

import { encryptedTokens, __testing__ } from "./prisma-extensions";

const { buildQuery, encryptCreateData, encryptUpdateData, ENCRYPTED_FIELDS } =
  __testing__;

describe("ENCRYPTED_FIELDS", () => {
  it("encrypts Dropbox and Box storage connection tokens", () => {
    expect(ENCRYPTED_FIELDS.storageConnection).toEqual([
      "accessToken",
      "refreshToken",
    ]);
  });
});

const FIELDS = ["webhookSecret"] as const;

describe("encryptCreateData", () => {
  it("encrypts a string field", () => {
    const data: Record<string, unknown> = { webhookSecret: "hunter2" };
    encryptCreateData(data, FIELDS);
    expect(data.webhookSecret).toMatch(/^v1:[0-9a-f]+$/);
  });

  it("leaves null untouched", () => {
    const data: Record<string, unknown> = { webhookSecret: null };
    encryptCreateData(data, FIELDS);
    expect(data.webhookSecret).toBeNull();
  });

  it("leaves absent fields absent", () => {
    const data: Record<string, unknown> = { otherField: "unchanged" };
    encryptCreateData(data, FIELDS);
    expect("webhookSecret" in data).toBe(false);
  });

  it("ignores non-string values", () => {
    const data: Record<string, unknown> = { webhookSecret: 42 };
    encryptCreateData(data, FIELDS);
    expect(data.webhookSecret).toBe(42);
  });

  it("no-ops when data is null or undefined", () => {
    expect(() => encryptCreateData(null, FIELDS)).not.toThrow();
    expect(() => encryptCreateData(undefined, FIELDS)).not.toThrow();
  });
});

describe("encryptUpdateData", () => {
  it("encrypts a flat string value", () => {
    const data: Record<string, unknown> = { webhookSecret: "hunter2" };
    encryptUpdateData(data, FIELDS);
    expect(data.webhookSecret).toMatch(/^v1:[0-9a-f]+$/);
  });

  it("encrypts the inner value of a { set } wrapper", () => {
    const data: Record<string, unknown> = {
      webhookSecret: { set: "hunter2" },
    };
    encryptUpdateData(data, FIELDS);
    expect((data.webhookSecret as { set: string }).set).toMatch(
      /^v1:[0-9a-f]+$/,
    );
  });

  it("leaves { set: null } untouched (clearing a field)", () => {
    const data: Record<string, unknown> = {
      webhookSecret: { set: null },
    };
    encryptUpdateData(data, FIELDS);
    expect((data.webhookSecret as { set: null }).set).toBeNull();
  });

  it("leaves null untouched", () => {
    const data: Record<string, unknown> = { webhookSecret: null };
    encryptUpdateData(data, FIELDS);
    expect(data.webhookSecret).toBeNull();
  });

  it("leaves absent fields absent", () => {
    const data: Record<string, unknown> = {};
    encryptUpdateData(data, FIELDS);
    expect(data).toEqual({});
  });

  it("ignores wrapper objects without a `set` key", () => {
    const data: Record<string, unknown> = {
      webhookSecret: { increment: 1 },
    };
    encryptUpdateData(data, FIELDS);
    expect(data.webhookSecret).toEqual({ increment: 1 });
  });
});

describe("buildQuery handlers", () => {
  const spec = { user: ["webhookSecret"] } as const;
  const queryFn = vi.fn(async (args: unknown) => args);

  beforeEach(() => {
    queryFn.mockClear();
  });

  it("create encrypts args.data and forwards to query()", async () => {
    const handlers = buildQuery(spec);
    const args = { data: { webhookSecret: "hunter2" } };
    await handlers.user.create({ args, query: queryFn });
    expect(args.data.webhookSecret).toMatch(/^v1:[0-9a-f]+$/);
    expect(queryFn).toHaveBeenCalledWith(args);
  });

  it("update encrypts args.data", async () => {
    const handlers = buildQuery(spec);
    const args = { data: { webhookSecret: "hunter2" } };
    await handlers.user.update({ args, query: queryFn });
    expect(args.data.webhookSecret).toMatch(/^v1:[0-9a-f]+$/);
  });

  it("updateMany encrypts args.data", async () => {
    const handlers = buildQuery(spec);
    const args = { data: { webhookSecret: "hunter2" } };
    await handlers.user.updateMany({ args, query: queryFn });
    expect(args.data.webhookSecret).toMatch(/^v1:[0-9a-f]+$/);
  });

  it("upsert encrypts both create and update branches independently", async () => {
    const handlers = buildQuery(spec);
    const args = {
      create: { webhookSecret: "created-value" },
      update: { webhookSecret: { set: "updated-value" } },
    };
    await handlers.user.upsert({ args, query: queryFn });
    expect(args.create.webhookSecret).toMatch(/^v1:[0-9a-f]+$/);
    expect(args.update.webhookSecret.set).toMatch(/^v1:[0-9a-f]+$/);
  });
});

const OIDC_CONFIG = {
  issuer: "https://idp.example.com/oidc",
  clientId: "test-client-id",
  clientSecret: "test-client-secret",
  pkce: true,
  scopes: ["openid", "email", "profile"],
};

type Extension = {
  result: Record<
    string,
    Record<
      string,
      { compute(row: Record<string, string | null>): string | null }
    >
  >;
  query: Record<
    string,
    Record<
      string,
      (options: {
        args: { data: Record<string, unknown> };
        query: (args: unknown) => Promise<unknown>;
      }) => Promise<unknown>
    >
  >;
};

// `Prisma.defineExtension` is mocked to hand back its callback, so applying the
// real extension to a stub client exposes the result/query handlers built from
// the real ENCRYPTED_FIELDS: no database and no test-only export needed.
const extension = (
  encryptedTokens as unknown as (client: {
    $extends: (config: unknown) => unknown;
  }) => Extension
)({ $extends: (config) => config });

describe("ssoProvider.oidcConfig", () => {
  const writeRow = async (oidcConfig: string | null) => {
    const args = { data: { providerId: "acme-oidc", oidcConfig } };
    const query = vi.fn(async (forwarded: unknown) => forwarded);
    await extension.query.ssoProvider.create({ args, query });
    return { raw: args.data.oidcConfig as string | null, query, args };
  };

  it("keeps the client secret out of the raw stored value", async () => {
    const { raw, query, args } = await writeRow(JSON.stringify(OIDC_CONFIG));

    expect(raw).toMatch(/^v1:[0-9a-f]+$/);
    expect(raw).not.toContain(OIDC_CONFIG.clientSecret);
    expect(raw).not.toContain(OIDC_CONFIG.clientId);
    expect(raw).not.toContain(OIDC_CONFIG.issuer);
    expect(query).toHaveBeenCalledWith(args);
  });

  it("reads the stored value back as the config SSO sign-in uses", async () => {
    const { raw } = await writeRow(JSON.stringify(OIDC_CONFIG));

    const readBack = extension.result.ssoProvider.oidcConfig.compute({
      oidcConfig: raw,
    });

    expect(JSON.parse(readBack as string)).toEqual(OIDC_CONFIG);
  });

  it("still reads a provider registered before encryption was added", () => {
    const plaintext = JSON.stringify(OIDC_CONFIG);

    expect(
      extension.result.ssoProvider.oidcConfig.compute({
        oidcConfig: plaintext,
      }),
    ).toBe(plaintext);
  });

  it("leaves a SAML provider's null oidcConfig untouched", async () => {
    const { raw } = await writeRow(null);

    expect(raw).toBeNull();
    expect(
      extension.result.ssoProvider.oidcConfig.compute({ oidcConfig: null }),
    ).toBeNull();
  });
});
