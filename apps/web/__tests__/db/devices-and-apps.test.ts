import { makeSignature } from "better-auth/crypto";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/prisma";
import { createScopedLogger } from "@/utils/logger";
import { betterAuthConfig } from "@/utils/auth";
import { mergeAccount } from "@/utils/user/merge-account";
import { getPremiumTransferOperations } from "@/utils/user/merge-premium";
import { getDevicesOverview } from "@/utils/devices/overview";
import { hashSessionToken } from "@/utils/devices/session-hash";
import { wasSignedOutElsewhere } from "@/utils/devices/signed-out-elsewhere";
import { signOutDevice, signOutOtherDevices } from "@/utils/devices/sessions";
import { revokeMcpConnection } from "@/utils/mcp/connections";
import {
  deactivateApiKeyAction,
  reactivateApiKeyAction,
} from "@/utils/actions/api-key";
import { signOutOtherDevicesAction } from "@/utils/actions/devices";
import { disconnectCalendarAction } from "@/utils/actions/calendar";

const { currentSession } = vi.hoisted(() => ({
  currentSession: {
    value: null as null | {
      userId: string;
      email: string;
      sessionId: string;
      emailOtp?: boolean;
    },
  },
}));

// Only the lookup of "who is asking" is replaced; sign-in itself is real.
vi.mock("@/utils/auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/utils/auth")>()),
  auth: vi.fn(async () => {
    const current = currentSession.value;
    if (!current) return null;
    return {
      user: { id: current.userId, email: current.email },
      session: { id: current.sessionId, emailOtp: Boolean(current.emailOtp) },
    };
  }),
}));
vi.mock("@/utils/user/merge-premium", () => ({
  getPremiumTransferOperations: vi.fn(),
}));
vi.mock("@/utils/redis/account-validation", () => ({
  invalidateAccountValidation: vi.fn(),
}));
vi.mock("next/headers", () => ({
  headers: async () =>
    new Headers({
      "x-forwarded-for": "203.0.113.20",
      "user-agent": "Mozilla/5.0 (Windows NT 10.0) Chrome/130.0 Safari/537.36",
    }),
  cookies: async () => ({ getAll: () => [], get: () => undefined }),
}));

const logger = createScopedLogger("devices-and-apps-test");
const ana = "devices-db-ana";
const ben = "devices-db-ben";
const userIds = [ana, ben];
const phone = "InboxApp/1.2 CFNetwork/1494 Darwin/23.4.0";
const laptop =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36";

describe.skipIf(!process.env.RUN_DB_TESTS)(
  "devices and connected apps (real database)",
  () => {
    beforeEach(async () => {
      vi.restoreAllMocks();
      vi.mocked(getPremiumTransferOperations).mockResolvedValue([]);
      currentSession.value = null;
      await cleanUp();
      await prisma.user.createMany({
        data: [
          { id: ana, email: "ana-devices@example.com" },
          { id: ben, email: "ben-devices@example.com" },
        ],
      });
    });

    afterAll(cleanUp);

    it("two people: neither sees, signs out or disconnects anything of the other, by list or by id", async () => {
      const anaSession = await signIn(ana, laptop);
      const benSession = await signIn(ben, phone);
      const anaMailbox = await createMailbox("ana", ana);
      const benMailbox = await createMailbox("ben", ben);
      const benCalendar = await prisma.calendarConnection.create({
        data: {
          provider: "google",
          email: "ben-cal@example.com",
          emailAccountId: benMailbox.emailAccountId,
        },
      });
      const benKey = await createKey(ben, benMailbox.emailAccountId, "ben-key");
      await createAiApp(ben, "ben-app");

      const overview = await getDevicesOverview({
        userId: ana,
        currentSessionId: anaSession.id,
        emailOtp: false,
      });
      expect(overview.devices.map((d) => d.id)).toEqual([anaSession.id]);
      expect(overview.aiApps).toEqual([]);
      expect(overview.accessKeys).toEqual([]);
      expect(overview.connections.map((c) => c.emailAccountId)).toEqual([
        anaMailbox.emailAccountId,
      ]);

      await expect(
        signOutDevice({
          userId: ana,
          sessionId: benSession.id,
          currentSessionId: anaSession.id,
        }),
      ).rejects.toThrow();
      expect(await prisma.session.count({ where: { userId: ben } })).toBe(1);

      await expect(
        revokeMcpConnection({ userId: ana, clientId: "ben-app" }),
      ).rejects.toThrow();
      expect(await prisma.oauthConsent.count({ where: { userId: ben } })).toBe(
        1,
      );

      currentSession.value = {
        userId: ana,
        email: "ana-devices@example.com",
        sessionId: anaSession.id,
      };
      // Her own mailbox id with his row id, and his mailbox id with his row id.
      const withOwnMailbox = await disconnectCalendarAction(
        anaMailbox.emailAccountId,
        { connectionId: benCalendar.id },
      );
      const withHisMailbox = await disconnectCalendarAction(
        benMailbox.emailAccountId,
        { connectionId: benCalendar.id },
      );
      expect(withOwnMailbox?.serverError).toBeTruthy();
      expect(withHisMailbox?.serverError).toBeTruthy();
      expect(await prisma.calendarConnection.count()).toBe(1);

      const deactivated = await deactivateApiKeyAction(
        anaMailbox.emailAccountId,
        { id: benKey.id },
      );
      expect(deactivated?.serverError ?? "failed").toBeTruthy();
      expect(
        (await prisma.apiKey.findUniqueOrThrow({ where: { id: benKey.id } }))
          .isActive,
      ).toBe(true);
    });

    it("a signed-out session is refused, its push token is gone, AI apps stay", async () => {
      const here = await signIn(ana, laptop);
      const phoneSession = await signIn(ana, phone);
      await createAiApp(ana, "ana-app");
      await prisma.mobilePushToken.create({
        data: {
          token: "devices-db-phone-token",
          platform: "IOS",
          userId: ana,
          sessionId: phoneSession.id,
        },
      });
      const cookie = await sessionCookie(phoneSession.token);
      expect(await getSessionFor(cookie)).not.toBeNull();

      await signOutDevice({
        userId: ana,
        sessionId: phoneSession.id,
        currentSessionId: here.id,
      });

      expect(await getSessionFor(cookie)).toBeNull();
      expect(
        await prisma.mobilePushToken.count({
          where: { token: "devices-db-phone-token" },
        }),
      ).toBe(0);
      expect(await prisma.oauthConsent.count({ where: { userId: ana } })).toBe(
        1,
      );
      expect(
        await prisma.session.findUnique({ where: { id: here.id } }),
      ).not.toBeNull();

      const [cookieName, cookieValue] = cookie.split("=");
      expect(
        await wasSignedOutElsewhere([{ name: cookieName, value: cookieValue }]),
      ).toBe(true);

      // A session that only ran out is not "signed out elsewhere".
      const ranOut = await signIn(ana, laptop);
      await prisma.session.update({
        where: { id: ranOut.id },
        data: { expires: new Date(Date.now() - 1000) },
      });
      const [ranOutName, ranOutValue] = (
        await sessionCookie(ranOut.token)
      ).split("=");
      expect(
        await wasSignedOutElsewhere([{ name: ranOutName, value: ranOutValue }]),
      ).toBe(false);
    });

    it("sign out all others keeps this one", async () => {
      const here = await signIn(ana, laptop);
      await signIn(ana, phone);
      await signIn(ana, laptop);
      const bens = await signIn(ben, laptop);

      const result = await signOutOtherDevices({
        userId: ana,
        currentSessionId: here.id,
      });

      expect(result.count).toBe(2);
      const remaining = await prisma.session.findMany({
        where: { userId: ana },
      });
      expect(remaining.map((s) => s.id)).toEqual([here.id]);
      expect(
        await prisma.session.findUnique({ where: { id: bens.id } }),
      ).not.toBeNull();
      expect(
        await prisma.signInLog.count({
          where: { userId: ana, event: "SIGNED_OUT_ELSEWHERE" },
        }),
      ).toBe(2);
    });

    it("every sign-in makes one log row; a failed log row doesn't stop the sign-in", async () => {
      const first = await signIn(ana, phone, "198.51.100.4");
      const rows = await prisma.signInLog.findMany({ where: { userId: ana } });
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        event: "SIGNED_IN",
        method: "PHONE_APP",
        ipAddress: "198.51.100.4",
        userAgent: phone,
      });
      expect(first.ipAddress).toBe("198.51.100.4");

      vi.spyOn(prisma.signInLog, "createMany").mockRejectedValueOnce(
        new Error("log table unavailable"),
      );
      const second = await signIn(ana, laptop);

      expect(
        await prisma.session.findUnique({ where: { id: second.id } }),
      ).not.toBeNull();
      expect(await prisma.signInLog.count({ where: { userId: ana } })).toBe(1);

      const context = await betterAuthConfig.$context;
      await context.internalAdapter.deleteSession(first.token);
      expect(
        await prisma.signInLog.count({
          where: { userId: ana, event: "SIGNED_OUT" },
        }),
      ).toBe(1);

      // Ran out: no row.
      await prisma.session.update({
        where: { id: second.id },
        data: { expires: new Date(Date.now() - 1000) },
      });
      await context.internalAdapter.deleteSession(second.token);
      expect(
        await prisma.signInLog.count({
          where: { userId: ana, event: "SIGNED_OUT" },
        }),
      ).toBe(1);
    });

    it("the log outlives the session and moves when two accounts are joined", async () => {
      const session = await signIn(ben, laptop);
      await prisma.session.delete({ where: { id: session.id } });
      expect(await prisma.signInLog.count({ where: { userId: ben } })).toBe(1);

      const source = await createMailbox("source", ben);
      await createMailbox("target", ana);

      await mergeAccount({
        sourceUserId: ben,
        targetUserId: ana,
        sourceAccountId: source.id,
        email: "devices-source@example.com",
        name: null,
        logger,
      });

      expect(await prisma.user.findUnique({ where: { id: ben } })).toBeNull();
      expect(await prisma.signInLog.count({ where: { userId: ana } })).toBe(1);
    });

    it("access key: disconnect, Undo, same key works", async () => {
      const here = await signIn(ana, laptop);
      const mailbox = await createMailbox("keys", ana);
      const key = await createKey(ana, mailbox.emailAccountId, "report key");
      currentSession.value = {
        userId: ana,
        email: "ana-devices@example.com",
        sessionId: here.id,
      };
      const listed = () =>
        getDevicesOverview({
          userId: ana,
          currentSessionId: here.id,
          emailOtp: false,
        }).then((o) => o.accessKeys);
      expect(await listed()).toEqual([
        {
          id: key.id,
          name: "report key",
          emailAccountId: mailbox.emailAccountId,
        },
      ]);

      const off = await deactivateApiKeyAction(mailbox.emailAccountId, {
        id: key.id,
      });
      expect(off?.serverError).toBeUndefined();
      expect(await listed()).toEqual([]);
      expect(
        await prisma.apiKey.findFirst({
          where: { hashedKey: "devices-db-hashed-key", isActive: true },
        }),
      ).toBeNull();

      const undo = await reactivateApiKeyAction(mailbox.emailAccountId, {
        id: key.id,
      });
      expect(undo?.serverError).toBeUndefined();
      expect(await listed()).toHaveLength(1);
      expect(
        (
          await prisma.apiKey.findFirst({
            where: { hashedKey: "devices-db-hashed-key", isActive: true },
          })
        )?.id,
      ).toBe(key.id);
    });
  },
);

async function signIn(
  userId: string,
  userAgent: string,
  ipAddress = "198.51.100.1",
) {
  const context = await betterAuthConfig.$context;
  return context.internalAdapter.createSession(userId, false, {
    ipAddress,
    userAgent,
  });
}

function cookies(sessionCookieHeader: string, marker: string | undefined) {
  const [name, value] = sessionCookieHeader.split("=");
  return [
    { name, value: decodeURIComponent(value) },
    { name: "signed-out-elsewhere", value: marker ?? "" },
  ];
}

async function sessionCookie(token: string) {
  const context = await betterAuthConfig.$context;
  const signature = await makeSignature(token, context.secret);
  return `${context.authCookies.sessionToken.name}=${encodeURIComponent(`${token}.${signature}`)}`;
}

async function getSessionFor(cookie: string) {
  return betterAuthConfig.api.getSession({
    headers: new Headers({ cookie }),
    query: { disableCookieCache: true, disableRefresh: true },
  });
}

async function createMailbox(suffix: string, userId: string) {
  const account = await prisma.account.create({
    data: {
      id: `devices-db-${suffix}`,
      userId,
      provider: "google",
      providerAccountId: `devices-db-${suffix}`,
      emailAccount: {
        create: { userId, email: `devices-${suffix}@example.com` },
      },
    },
    include: { emailAccount: { select: { id: true } } },
  });
  return { id: account.id, emailAccountId: account.emailAccount!.id };
}

async function createKey(userId: string, emailAccountId: string, name: string) {
  return prisma.apiKey.create({
    data: {
      userId,
      emailAccountId,
      name,
      hashedKey: "devices-db-hashed-key",
      isActive: true,
      scopes: ["STATS_READ"],
    },
  });
}

async function createAiApp(userId: string, clientId: string) {
  await prisma.oauthClient.create({
    data: { clientId, name: `App ${clientId}`, scopes: [], redirectUris: [] },
  });
  await prisma.oauthConsent.create({
    data: {
      clientId,
      userId,
      scopes: ["mcp:read"],
      createdAt: new Date(),
      updatedAt: new Date(),
    },
  });
}

async function cleanUp() {
  await prisma.oauthClient.deleteMany({
    where: { clientId: { in: ["ben-app", "ana-app"] } },
  });
  await prisma.mobilePushToken.deleteMany({
    where: { token: "devices-db-phone-token" },
  });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
}

describe.skipIf(!process.env.RUN_DB_TESTS)(
  "devices and connected apps: edges (real database)",
  () => {
    beforeEach(async () => {
      vi.restoreAllMocks();
      currentSession.value = null;
      await cleanUp();
      await prisma.user.createMany({
        data: [{ id: ana, email: "ana-devices@example.com" }],
      });
    });
    afterAll(cleanUp);

    it("signing out all others leaves a session that ran out alone, so it goes to /login", async () => {
      const here = await signIn(ana, laptop);
      const ranOut = await signIn(ana, laptop);
      await prisma.session.update({
        where: { id: ranOut.id },
        data: { expires: new Date(Date.now() - 1000) },
      });

      const result = await signOutOtherDevices({
        userId: ana,
        currentSessionId: here.id,
      });

      expect(result.count).toBe(0);
      expect(
        await prisma.signInLog.count({
          where: { userId: ana, event: "SIGNED_OUT_ELSEWHERE" },
        }),
      ).toBe(0);
    });

    it("signing out one phone ends only its own push tokens; old tokens without a sign-in stay", async () => {
      const here = await signIn(ana, laptop);
      const phoneSession = await signIn(ana, phone);
      const otherPhone = await signIn(ana, phone);
      await prisma.mobilePushToken.createMany({
        data: [
          {
            token: "devices-db-mine",
            platform: "IOS",
            userId: ana,
            sessionId: phoneSession.id,
          },
          {
            token: "devices-db-other-phone",
            platform: "IOS",
            userId: ana,
            sessionId: otherPhone.id,
          },
          { token: "devices-db-old", platform: "IOS", userId: ana },
        ],
      });

      await signOutDevice({
        userId: ana,
        sessionId: phoneSession.id,
        currentSessionId: here.id,
      });

      const left = await prisma.mobilePushToken.findMany({
        where: { userId: ana },
        select: { token: true },
        orderBy: { token: "asc" },
      });
      expect(left.map((row) => row.token)).toEqual([
        "devices-db-old",
        "devices-db-other-phone",
      ]);
    });

    it("sign out all other devices also removes old tokens without a sign-in, even with no other session", async () => {
      const here = await signIn(ana, laptop);
      await prisma.mobilePushToken.createMany({
        data: [
          { token: "devices-db-old", platform: "IOS", userId: ana },
          {
            token: "devices-db-here",
            platform: "IOS",
            userId: ana,
            sessionId: here.id,
          },
        ],
      });

      await signOutOtherDevices({ userId: ana, currentSessionId: here.id });

      const left = await prisma.mobilePushToken.findMany({
        where: { userId: ana },
        select: { token: true },
      });
      expect(left.map((row) => row.token)).toEqual(["devices-db-here"]);
    });

    it("someone signed in by email code can sign out the other devices, but not manage AI apps or keys", async () => {
      const here = await signIn(ana, laptop);
      const other = await signIn(ana, phone);
      currentSession.value = {
        userId: ana,
        email: "ana-devices@example.com",
        sessionId: here.id,
        emailOtp: true,
      };

      const result = await signOutOtherDevicesAction();

      expect(result?.serverError).toBeUndefined();
      expect(
        await prisma.session.findUnique({ where: { id: other.id } }),
      ).toBeNull();
      expect(await prisma.session.count({ where: { userId: ana } })).toBe(1);

      const mailbox = await createMailbox("otp-keys", ana);
      const key = await createKey(ana, mailbox.emailAccountId, "otp");
      const refused = await deactivateApiKeyAction(mailbox.emailAccountId, {
        id: key.id,
      });
      expect(refused?.serverError).toBeTruthy();
    });

    it("signed out elsewhere, then a new sign-in, then a later refusal: nobody is signed out and nothing is wiped", async () => {
      const here = await signIn(ana, laptop);
      const stale = await signIn(ana, laptop);
      const staleCookie = await sessionCookie(stale.token);
      await signOutDevice({
        userId: ana,
        sessionId: stale.id,
        currentSessionId: here.id,
      });

      // The stale tab gets its refusal and the marker for its own session.
      const refused = await betterAuthConfig.api.getSession({
        headers: new Headers({ cookie: staleCookie }),
        query: { disableCookieCache: true, disableRefresh: true },
        returnHeaders: true,
      });
      const marker = /signed-out-elsewhere=([^;]+)/.exec(
        refused.headers.get("set-cookie") ?? "",
      )?.[1];
      expect(marker).toBe(hashSessionToken(stale.token));
      expect(await wasSignedOutElsewhere(cookies(staleCookie, marker))).toBe(
        true,
      );

      // The same person signs in again, on the same device, and the cookie
      // jar still holds the marker. Later that session is refused too.
      const fresh = await signIn(ana, laptop);
      const freshCookie = await sessionCookie(fresh.token);
      const valid = await betterAuthConfig.api.getSession({
        headers: new Headers({
          cookie: `${freshCookie}; signed-out-elsewhere=${marker}`,
        }),
        query: { disableCookieCache: true, disableRefresh: true },
        returnHeaders: true,
      });
      expect(valid.response).not.toBeNull();
      expect(valid.headers.get("set-cookie") ?? "").toMatch(
        /signed-out-elsewhere=;/,
      );

      await prisma.session.update({
        where: { id: fresh.id },
        data: { expires: new Date(Date.now() - 1000) },
      });
      expect(await wasSignedOutElsewhere(cookies(freshCookie, marker))).toBe(
        false,
      );
    });

    it("an access key that ran out meanwhile cannot be switched on by Undo, with one plain sentence", async () => {
      const here = await signIn(ana, laptop);
      const mailbox = await createMailbox("ran-out-key", ana);
      const key = await createKey(ana, mailbox.emailAccountId, "ran-out");
      await prisma.apiKey.update({
        where: { id: key.id },
        data: { isActive: false, expiresAt: new Date(Date.now() - 1000) },
      });
      currentSession.value = {
        userId: ana,
        email: "ana-devices@example.com",
        sessionId: here.id,
      };

      const undo = await reactivateApiKeyAction(mailbox.emailAccountId, {
        id: key.id,
      });

      expect(undo?.serverError).toBe(
        "This access key has run out, so it can't be turned back on.",
      );
      expect(
        (await prisma.apiKey.findUnique({ where: { id: key.id } }))?.isActive,
      ).toBe(false);
    });

    it("the first look-up of a signed-out device leaves the marker, even when it is not an API route", async () => {
      const here = await signIn(ana, laptop);
      const other = await signIn(ana, laptop);
      const cookie = await sessionCookie(other.token);
      await signOutDevice({
        userId: ana,
        sessionId: other.id,
        currentSessionId: here.id,
      });

      const { headers, response } = await betterAuthConfig.api.getSession({
        headers: new Headers({ cookie }),
        query: { disableCookieCache: true, disableRefresh: true },
        returnHeaders: true,
      });

      expect(response).toBeNull();
      expect(headers.get("set-cookie")).toContain(
        `signed-out-elsewhere=${hashSessionToken(other.token)}`,
      );
    });

    it("a session that ran out leaves no marker", async () => {
      const ranOut = await signIn(ana, laptop);
      const cookie = await sessionCookie(ranOut.token);
      await prisma.session.update({
        where: { id: ranOut.id },
        data: { expires: new Date(Date.now() - 1000) },
      });

      const { headers } = await betterAuthConfig.api.getSession({
        headers: new Headers({ cookie }),
        query: { disableCookieCache: true, disableRefresh: true },
        returnHeaders: true,
      });

      expect(headers.get("set-cookie") ?? "").not.toContain(
        "signed-out-elsewhere",
      );
    });

    it("a failed history write stops the sign-out instead of half doing it", async () => {
      const here = await signIn(ana, laptop);
      const other = await signIn(ana, laptop);
      await prisma.mobilePushToken.create({
        data: {
          token: "devices-db-other-token",
          platform: "IOS",
          userId: ana,
          sessionId: other.id,
        },
      });
      vi.spyOn(prisma.signInLog, "createMany").mockRejectedValueOnce(
        new Error("log table unavailable"),
      );

      await expect(
        signOutDevice({
          userId: ana,
          sessionId: other.id,
          currentSessionId: here.id,
        }),
      ).rejects.toThrow();

      expect(
        await prisma.session.findUnique({ where: { id: other.id } }),
      ).not.toBeNull();
      expect(
        await prisma.mobilePushToken.count({
          where: { token: "devices-db-other-token" },
        }),
      ).toBe(1);
      expect(
        await prisma.signInLog.count({
          where: { userId: ana, event: "SIGNED_OUT_ELSEWHERE" },
        }),
      ).toBe(0);
    });

    it("a failed history write leaves everything when signing out all other devices", async () => {
      const here = await signIn(ana, laptop);
      const other = await signIn(ana, phone);
      await prisma.mobilePushToken.createMany({
        data: [
          {
            token: "devices-db-other-token",
            platform: "IOS",
            userId: ana,
            sessionId: other.id,
          },
          // Registered before tokens followed a sign-in: no session of its own.
          {
            token: "devices-db-old-token",
            platform: "IOS",
            userId: ana,
            sessionId: null,
          },
        ],
      });
      vi.spyOn(prisma.signInLog, "createMany").mockRejectedValueOnce(
        new Error("log table unavailable"),
      );

      await expect(
        signOutOtherDevices({ userId: ana, currentSessionId: here.id }),
      ).rejects.toThrow();

      expect(await prisma.session.count({ where: { userId: ana } })).toBe(2);
      expect(
        await prisma.mobilePushToken.count({
          where: {
            token: { in: ["devices-db-other-token", "devices-db-old-token"] },
          },
        }),
      ).toBe(2);
      expect(
        await prisma.signInLog.count({
          where: { userId: ana, event: "SIGNED_OUT_ELSEWHERE" },
        }),
      ).toBe(0);
    });

    it("an access key turned off long ago cannot be switched on by Undo", async () => {
      const here = await signIn(ana, laptop);
      const mailbox = await createMailbox("old-key", ana);
      const key = await createKey(ana, mailbox.emailAccountId, "old");
      await prisma.apiKey.update({
        where: { id: key.id },
        data: { isActive: false },
      });
      await prisma.$executeRaw`UPDATE "ApiKey" SET "updatedAt" = now() - interval '2 hours' WHERE id = ${key.id}`;
      currentSession.value = {
        userId: ana,
        email: "ana-devices@example.com",
        sessionId: here.id,
      };

      const undo = await reactivateApiKeyAction(mailbox.emailAccountId, {
        id: key.id,
      });

      expect(undo?.serverError).toBeTruthy();
    });
  },
);
