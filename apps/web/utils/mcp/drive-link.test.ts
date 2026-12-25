import { beforeEach, describe, expect, it, vi } from "vitest";
import { SignJWT } from "jose";
import prisma from "@/utils/__mocks__/prisma";
import {
  assertDriveLinkActive,
  checkDriveAccountMatch,
  endPersonAccess,
  isDriveAddressVerified,
  syncDriveLinkToMemberships,
} from "@/utils/mcp/drive-link";

vi.mock("@/utils/prisma");
const { env } = vi.hoisted(() => ({
  env: { MICROSOFT_TENANT_ID: "common" },
}));
vi.mock("@/env", () => ({ env }));

beforeEach(() => {
  vi.clearAllMocks();
  env.MICROSOFT_TENANT_ID = "common";
});

describe("leaving", () => {
  it("revokes sessions, grants, tokens and keys in one transaction, leaving the drive mark alone", async () => {
    await endPersonAccess("user");
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    for (const model of [
      prisma.session,
      prisma.oauthConsent,
      prisma.oauthRefreshToken,
      prisma.oauthAccessToken,
      prisma.apiKey,
    ])
      expect(model.deleteMany).toHaveBeenCalledWith({
        where: { userId: "user" },
      });
    expect(prisma.user.update).not.toHaveBeenCalled();
    expect(prisma.emailAccount.delete).not.toHaveBeenCalled();
    expect(prisma.account.delete).not.toHaveBeenCalled();
  });

  it("writes the mark in one statement that reads the memberships itself, behind a lock on the person's row", () => {
    expect(syncDriveLinkToMemberships("user")).toHaveLength(2);

    const lock = sqlOf(prisma.$queryRaw);
    expect(lock.text).toContain('SELECT id FROM "User" WHERE id = $1');
    expect(lock.text).toContain("FOR UPDATE");
    expect(lock.values).toEqual(["user"]);

    const write = sqlOf(prisma.$executeRaw);
    expect(write.text).toContain('UPDATE "User"');
    expect(write.text).toContain('"driveLinkEndedAt" = CASE');
    expect(write.text).toContain('FROM "Member"');
    expect(write.text).toContain('"EmailAccount"."userId" = "User".id');
    expect(write.text).toContain("THEN NULL");
    expect(write.text).toContain(
      'ELSE COALESCE("User"."driveLinkEndedAt", NOW())',
    );
    expect(write.text).toContain("WHERE id = $1");
    expect(write.values).toEqual(["user"]);
  });

  it("leaves the memberships to the statement: no count and no write of its own", () => {
    syncDriveLinkToMemberships("user");
    expect(prisma.member.count).not.toHaveBeenCalled();
    expect(prisma.user.update).not.toHaveBeenCalled();
  });

  it("refuses the drive tools after the link ended, and again once the mark is cleared", async () => {
    prisma.user.findUnique.mockResolvedValue({
      driveLinkEndedAt: new Date(),
      scimAccessDisabled: false,
    } as never);
    await expect(assertDriveLinkActive("user")).rejects.toThrow(
      "Ask an admin to add them back",
    );

    prisma.user.findUnique.mockResolvedValue({
      driveLinkEndedAt: null,
      scimAccessDisabled: false,
    } as never);
    await expect(assertDriveLinkActive("user")).resolves.toBeUndefined();
  });

  it("refuses the drive tools for a person disabled by their organization", async () => {
    prisma.user.findUnique.mockResolvedValue({
      driveLinkEndedAt: null,
      scimAccessDisabled: true,
    } as never);
    await expect(assertDriveLinkActive("user")).rejects.toThrow();
  });
});

describe("isDriveAddressVerified", () => {
  it("accepts an address Google verified", async () => {
    prisma.account.findMany.mockResolvedValue([
      { provider: "google", id_token: await token({ email_verified: true }) },
    ] as never);
    expect(await verified()).toBe(true);
  });

  it("rejects an address Google did not verify", async () => {
    prisma.account.findMany.mockResolvedValue([
      { provider: "google", id_token: await token({ email_verified: false }) },
    ] as never);
    prisma.user.findUnique.mockResolvedValue(null);
    expect(await verified()).toBe(false);
  });

  it("accepts a Microsoft account from the configured tenant only", async () => {
    env.MICROSOFT_TENANT_ID = "tenant-1";
    prisma.account.findMany.mockResolvedValue([
      { provider: "microsoft", id_token: await token({ tid: "tenant-1" }) },
    ] as never);
    expect(await verified()).toBe(true);

    prisma.account.findMany.mockResolvedValue([
      { provider: "microsoft", id_token: await token({ tid: "other" }) },
    ] as never);
    prisma.user.findUnique.mockResolvedValue(null);
    expect(await verified()).toBe(false);
  });

  it("with the common tenant trusts a Microsoft address only after our own email code", async () => {
    prisma.account.findMany.mockResolvedValue([
      { provider: "microsoft", id_token: await token({ tid: "any" }) },
    ] as never);
    prisma.user.findUnique.mockResolvedValue({
      email: "Ana@x.com",
      emailVerified: false,
      sessions: [],
    } as never);
    expect(await verified()).toBe(false);

    prisma.user.findUnique.mockResolvedValue({
      email: "Ana@x.com",
      emailVerified: true,
      sessions: [{ id: "s" }],
    } as never);
    expect(await verified()).toBe(true);
  });
});

describe("checkDriveAccountMatch", () => {
  const check = () =>
    checkDriveAccountMatch({
      userId: "user",
      email: "Ana@x.com",
      pdsUserId: "pds-1",
    });

  beforeEach(() => {
    prisma.account.findMany.mockResolvedValue([
      { provider: "google", id_token: null },
    ] as never);
    prisma.user.findUnique.mockResolvedValue({
      email: "ana@x.com",
      emailVerified: true,
      sessions: [{ id: "s" }],
    } as never);
    prisma.user.findFirst.mockResolvedValue(null);
  });

  it("accepts a verified address nobody else holds or owns", async () => {
    expect(await check()).toEqual({ ok: true });
  });

  it("a newly linked Microsoft mailbox in our tenant gets its drive", async () => {
    env.MICROSOFT_TENANT_ID = "tenant-1";
    prisma.user.findUnique.mockResolvedValue(null);
    prisma.account.findMany.mockResolvedValue([
      { provider: "microsoft", id_token: await token({ tid: "tenant-1" }) },
    ] as never);
    expect(await check()).toEqual({ ok: true });
  });

  it("a mailbox stored as Ana@contoso.com is verified and gets its drive", async () => {
    env.MICROSOFT_TENANT_ID = "tenant-1";
    const linked = {
      provider: "microsoft",
      id_token: await token({ tid: "tenant-1" }),
    };
    // A mailbox table that answers the lookup the way the database would.
    prisma.account.findMany.mockImplementation((async (args: MailboxQuery) =>
      matchesAddress("Ana@contoso.com", args?.where?.emailAccount?.email)
        ? [linked]
        : []) as never);
    prisma.user.findUnique.mockResolvedValue(null);
    prisma.user.findFirst.mockResolvedValue(null);
    expect(
      await checkDriveAccountMatch({
        userId: "user",
        email: "ana@contoso.com",
        pdsUserId: "pds-1",
      }),
    ).toEqual({ ok: true });
  });

  it("refuses an address that is not verified, without looking further", async () => {
    prisma.user.findUnique.mockResolvedValue(null);
    expect(await check()).toEqual({
      ok: false,
      reason: "address not verified for this person",
    });
    expect(prisma.user.findFirst).not.toHaveBeenCalled();
  });

  it("refuses when a colleague already holds the drive account id", async () => {
    prisma.user.findFirst.mockResolvedValueOnce({ id: "colleague" } as never);
    expect(await check()).toEqual({
      ok: false,
      reason: "drive account held by someone else",
    });
  });

  it("refuses when the address is a colleague's sign-in address or only mailbox and they hold no id yet", async () => {
    prisma.user.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: "colleague" } as never);
    expect(await check()).toEqual({
      ok: false,
      reason: "address belongs to another person",
    });
    const where = prisma.user.findFirst.mock.calls[1][0]?.where;
    expect(where?.id).toEqual({ not: "user" });
    expect(JSON.stringify(where?.OR)).toContain("every");
  });
});

function verified() {
  return isDriveAddressVerified({ userId: "user", email: "ana@x.com" });
}

/** The SQL of a tagged-template raw call, with $n where its parameters go. */
function sqlOf(raw: unknown) {
  const [strings, ...values] = (
    raw as { mock: { calls: [readonly string[], ...unknown[]][] } }
  ).mock.calls.at(-1)!;
  return {
    text: strings.reduce(
      (sql, part, index) =>
        index < values.length ? `${sql}${part}$${index + 1}` : sql + part,
      "",
    ),
    values,
  };
}

function token(claims: Record<string, unknown>) {
  return new SignJWT(claims)
    .setProtectedHeader({ alg: "HS256" })
    .sign(new TextEncoder().encode("test-secret-test-secret-test-secret"));
}

type MailboxQuery = {
  where?: { emailAccount?: { email?: string | MailboxCondition } };
};

type MailboxCondition = { equals?: string; mode?: string };

function matchesAddress(stored: string, condition: unknown) {
  if (typeof condition === "string") return stored === condition;
  const { equals, mode } = (condition ?? {}) as MailboxCondition;
  if (typeof equals !== "string") return false;
  return mode === "insensitive"
    ? stored.toLowerCase() === equals.toLowerCase()
    : stored === equals;
}
