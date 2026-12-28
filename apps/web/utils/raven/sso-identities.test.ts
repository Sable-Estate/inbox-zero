import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import fixture from "./sso-contract.fixture.json";
import { createRavenAssertion } from "./sso-assertion";
import { getRavenIdentities } from "./sso-identities";

vi.mock("@/utils/prisma");

// id_tokens are made here, never pasted.
function makeIdToken(claims: Record<string, unknown>) {
  const part = (value: unknown) =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${part({ alg: "RS256" })}.${part(claims)}.signature`;
}

function googleRow(email: string, subject = "google-sub-1") {
  return {
    provider: "google",
    providerAccountId: subject,
    id_token: null,
    emailAccount: { email },
  };
}

function microsoftRow(
  email: string,
  {
    oid = "ms-oid-1",
    tid = "tenant-1",
    providerAccountId = oid,
    idToken = true,
  }: {
    oid?: string;
    tid?: string | null;
    providerAccountId?: string;
    idToken?: boolean;
  } = {},
) {
  return {
    provider: "microsoft",
    providerAccountId,
    id_token: idToken
      ? makeIdToken({ oid, ...(tid ? { tid } : {}), sub: "pairwise-sub" })
      : null,
    emailAccount: { email },
  };
}

const ownEmail = "ada@example.test";

describe("raven identities", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("asks only for connected google and microsoft accounts with a mailbox", async () => {
    prisma.account.findMany.mockResolvedValue([] as never);
    await getRavenIdentities("user_1", ownEmail);
    expect(prisma.account.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          userId: "user_1",
          provider: { in: ["google", "microsoft"] },
          disconnectedAt: null,
          emailAccount: { isNot: null },
        }),
      }),
    );
  });

  it("carries a Google account at the person's own address", async () => {
    prisma.account.findMany.mockResolvedValue([googleRow(ownEmail)] as never);
    expect(await getRavenIdentities("user_1", ownEmail)).toEqual([
      { provider: "google", subject: "google-sub-1", tenant: "" },
    ]);
  });

  it("carries a Microsoft account whose id_token proves oid and tid", async () => {
    prisma.account.findMany.mockResolvedValue([
      microsoftRow(ownEmail),
    ] as never);
    expect(await getRavenIdentities("user_1", ownEmail)).toEqual([
      { provider: "microsoft", subject: "ms-oid-1", tenant: "tenant-1" },
    ]);
  });

  it("leaves out a Microsoft row keyed on another id, without tid, or without an id_token", async () => {
    prisma.account.findMany.mockResolvedValue([
      microsoftRow(ownEmail, { providerAccountId: "legacy-sub" }),
      microsoftRow(ownEmail, { tid: null }),
      microsoftRow(ownEmail, { idToken: false }),
    ] as never);
    expect(await getRavenIdentities("user_1", ownEmail)).toEqual([]);
  });

  it("leaves out a second connected mailbox at another address", async () => {
    prisma.account.findMany.mockResolvedValue([
      googleRow(ownEmail),
      googleRow("shared@example.test", "google-sub-2"),
      microsoftRow("colleague@example.test", { oid: "ms-oid-2" }),
    ] as never);
    expect(await getRavenIdentities("user_1", ownEmail)).toEqual([
      { provider: "google", subject: "google-sub-1", tenant: "" },
    ]);
  });

  it("ignores capitals and outer spaces on the mailbox address", async () => {
    prisma.account.findMany.mockResolvedValue([
      googleRow("ADA@EXAMPLE.TEST"),
      microsoftRow(" ada@example.test "),
    ] as never);
    expect(await getRavenIdentities("user_1", " Ada@Example.Test ")).toEqual([
      { provider: "google", subject: "google-sub-1", tenant: "" },
      { provider: "microsoft", subject: "ms-oid-1", tenant: "tenant-1" },
    ]);
  });

  it("builds the fixture claims from two mailbox rows differing only in capitals", async () => {
    const google = fixture.claims.identities[0];
    const microsoft = fixture.claims.identities[1];
    prisma.account.findMany.mockResolvedValue([
      googleRow("ada@example.test", google.subject),
      microsoftRow("ADA@EXAMPLE.TEST", {
        oid: microsoft.subject,
        tid: microsoft.tenant,
      }),
    ] as never);
    const identities = await getRavenIdentities(
      fixture.claims.personId,
      "Ada@Example.Test",
    );
    expect(identities).toEqual(fixture.claims.identities);
    const assertion = createRavenAssertion({
      user: {
        id: fixture.claims.personId,
        email: fixture.claims.email,
        name: fixture.claims.name,
      },
      sid: fixture.claims.sid,
      secret: fixture.secret,
      now: new Date(fixture.now * 1000),
      identities,
    });
    expect(assertion).toBe(fixture.assertion);
  });

  it("leaves out an account without a mailbox row", async () => {
    prisma.account.findMany.mockResolvedValue([
      { ...googleRow(ownEmail), emailAccount: null },
    ] as never);
    expect(await getRavenIdentities("user_1", ownEmail)).toEqual([]);
  });

  it("counts a disconnected account again once it is reconnected", async () => {
    // The query only returns connected rows; a reconnected row is one of them.
    prisma.account.findMany.mockResolvedValue([googleRow(ownEmail)] as never);
    expect(await getRavenIdentities("user_1", ownEmail)).toHaveLength(1);
    expect(prisma.account.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ disconnectedAt: null }),
      }),
    );
  });

  it("gives an empty list when nothing matches", async () => {
    prisma.account.findMany.mockResolvedValue([] as never);
    expect(await getRavenIdentities("user_1", ownEmail)).toEqual([]);
  });
});
