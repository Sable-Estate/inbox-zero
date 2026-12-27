import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import { decryptToken, encryptToken } from "@/utils/encryption";
import { clearCrmCache, cachedForPerson } from "@/utils/crm/cache";
import {
  buildAuthorizationUrl,
  createPkcePair,
  exchangeCodeAndLink,
  getLinkStatus,
  readStoredLink,
  revokeInBackground,
  unlinkSalesforce,
} from "@/utils/crm/salesforce/link";
import { createFakeSalesforce } from "@/__tests__/helpers/fake-salesforce";

const afterTasks: Array<() => Promise<void>> = [];
vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  after: (task: () => Promise<void>) => afterTasks.push(task),
}));
vi.mock("server-only", () => ({}));
vi.mock("@/utils/prisma");
vi.mock("@/env", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/env")>();
  return {
    ...original,
    env: {
      ...original.env,
      SALESFORCE_CLIENT_ID: "made-up-app-id",
      SALESFORCE_CLIENT_SECRET: "made-up-app-secret",
      EMAIL_ENCRYPT_SECRET: "made-up-secret-for-tests-0123456789",
      EMAIL_ENCRYPT_SALT: "made-up-salt",
    },
  };
});

describe("Salesforce link", () => {
  let fake: ReturnType<typeof createFakeSalesforce>;
  beforeEach(() => {
    fake = createFakeSalesforce({});
    vi.stubGlobal("fetch", fake.fetch);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
    afterTasks.length = 0;
  });

  it("asks Salesforce for the code flow with PKCE and the two scopes", () => {
    const { challenge } = createPkcePair();
    const url = new URL(
      buildAuthorizationUrl({
        isSandbox: false,
        redirectUri: "https://app.example/api/salesforce/callback",
        state: "s1",
        challenge,
      }),
    );
    expect(url.origin).toBe("https://login.salesforce.com");
    expect(url.searchParams.get("response_type")).toBe("code");
    expect(url.searchParams.get("scope")).toBe("api refresh_token");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("code_challenge")).toBe(challenge);
    expect(url.searchParams.get("client_id")).toBe("made-up-app-id");
  });

  it("uses test.salesforce.com for a sandbox org", () => {
    const url = new URL(
      buildAuthorizationUrl({
        isSandbox: true,
        redirectUri: "https://app.example/cb",
        state: "s",
        challenge: "c",
      }),
    );
    expect(url.origin).toBe("https://test.salesforce.com");
  });

  it("stores the tokens encrypted for one person", async () => {
    prisma.salesforceConnection.upsert.mockResolvedValue({} as never);
    await exchangeCodeAndLink({
      userId: "user-ada",
      code: "made-up-code",
      verifier: "v",
      isSandbox: false,
      redirectUri: "https://app.example/cb",
    });
    const call = prisma.salesforceConnection.upsert.mock.calls[0][0];
    expect(call.where).toEqual({ userId: "user-ada" });
    expect(call.create.accessToken).not.toContain("code-access-token");
    expect(decryptToken(call.create.refreshToken)).toBe("code-refresh-token");
    expect(call.create.needsReconnect).toBe(false);
  });

  it("revokes the old refresh token when someone signs in again", async () => {
    prisma.salesforceConnection.findUnique.mockResolvedValue({
      isSandbox: false,
      refreshToken: encryptToken("old-refresh-token"),
    } as never);
    prisma.salesforceConnection.upsert.mockResolvedValue({} as never);
    const spy = vi.fn(fake.fetch);
    vi.stubGlobal("fetch", spy);
    await exchangeCodeAndLink({
      userId: "user-ada",
      code: "c",
      verifier: "v",
      isSandbox: false,
      redirectUri: "https://app.example/cb",
    });
    const revoked = spy.mock.calls.find(([url]) =>
      String(url).endsWith("/services/oauth2/revoke"),
    );
    expect(String(revoked?.[1]?.body)).toContain("old-refresh-token");
  });

  it("keeps trying to revoke the old token when it failed on signing in again", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    prisma.salesforceConnection.findUnique.mockResolvedValue({
      isSandbox: false,
      refreshToken: encryptToken("old-refresh-token"),
    } as never);
    prisma.salesforceConnection.upsert.mockResolvedValue({} as never);
    fake.state.revokeFailures = 1;
    await exchangeCodeAndLink({
      userId: "user-ada",
      code: "c",
      verifier: "v",
      isSandbox: false,
      redirectUri: "https://app.example/cb",
    });
    expect(prisma.salesforceConnection.upsert).toHaveBeenCalled();
    expect(afterTasks).toHaveLength(1);
    const done = afterTasks[0]();
    await vi.advanceTimersByTimeAsync(10_000);
    await done;
    expect(fake.state.revokeCalls).toEqual([
      "old-refresh-token",
      "old-refresh-token",
    ]);
  });

  it("refuses an instance address outside Salesforce's domains", async () => {
    const evil = vi.fn(async () =>
      Response.json({
        access_token: "a",
        refresh_token: "r",
        instance_url: "https://evil.example",
      }),
    );
    vi.stubGlobal("fetch", evil);
    await expect(
      exchangeCodeAndLink({
        userId: "u",
        code: "c",
        verifier: "v",
        isSandbox: false,
        redirectUri: "https://app.example/cb",
      }),
    ).rejects.toThrow();
    expect(prisma.salesforceConnection.upsert).not.toHaveBeenCalled();
  });

  it("revokes at Salesforce, deletes the link and clears the cache", async () => {
    prisma.salesforceConnection.findUnique.mockResolvedValue({
      isSandbox: false,
      refreshToken: "plain-refresh",
    } as never);
    prisma.salesforceConnection.deleteMany.mockResolvedValue({ count: 1 });
    await cachedForPerson("user-ada", "k", async () => "cached");
    await unlinkSalesforce("user-ada");
    expect(prisma.salesforceConnection.deleteMany).toHaveBeenCalledWith({
      where: { userId: "user-ada" },
    });
    const reloaded = await cachedForPerson("user-ada", "k", async () => "new");
    expect(reloaded).toBe("new");
    clearCrmCache();
  });

  it("keeps trying a revoke that failed, in the background", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    prisma.salesforceConnection.findUnique.mockResolvedValue({
      isSandbox: false,
      refreshToken: "plain-refresh",
    } as never);
    prisma.salesforceConnection.deleteMany.mockResolvedValue({ count: 1 });
    fake.state.revokeFailures = 2;
    await unlinkSalesforce("user-ada");
    // Unlinked at once; the first revoke failed and the rest is queued.
    expect(prisma.salesforceConnection.deleteMany).toHaveBeenCalled();
    expect(afterTasks).toHaveLength(1);
    const done = afterTasks[0]();
    await vi.advanceTimersByTimeAsync(60_000);
    await done;
    expect(fake.state.revokeCalls).toEqual([
      "plain-refresh",
      "plain-refresh",
      "plain-refresh",
    ]);
  });

  it("revokes a link in the background for a deleted person", async () => {
    revokeInBackground({ isSandbox: false, token: "plain-refresh" });
    await afterTasks[0]();
    expect(fake.state.revokeCalls).toEqual(["plain-refresh"]);
  });

  it("does not stop on a link that cannot be read", async () => {
    prisma.salesforceConnection.findUnique.mockRejectedValue(new Error("down"));
    await expect(readStoredLink("user-ada")).resolves.toBeNull();
  });

  it("reports the state of a link", async () => {
    prisma.salesforceConnection.findUnique.mockResolvedValue(null);
    expect((await getLinkStatus("u")).state).toBe("not_linked");
    prisma.salesforceConnection.findUnique.mockResolvedValue({
      needsReconnect: true,
    } as never);
    expect((await getLinkStatus("u")).state).toBe("reconnect");
    prisma.salesforceConnection.findUnique.mockResolvedValue({
      needsReconnect: false,
    } as never);
    expect((await getLinkStatus("u")).state).toBe("linked");
  });
});
