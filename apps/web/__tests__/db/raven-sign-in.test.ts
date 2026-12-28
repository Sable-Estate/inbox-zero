import { createHash, createHmac } from "node:crypto";
import { NextRequest } from "next/server";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

// env.ts validates on module evaluation, before the imports below run.
vi.hoisted(() => {
  process.env.RAVEN_SSO_SECRET = "YOUR_DB_TEST_SECRET_0123456789_ABCDEFGHIJK";
  process.env.RAVEN_URL = "https://raven.example.test";
});

import prisma from "@/utils/prisma";
import { betterAuthConfig } from "@/utils/auth";
import { hashSessionToken } from "@/utils/devices/session-hash";
import { createRavenAssertion } from "@/utils/raven/sso-assertion";
import { consumeRavenCode, createRavenCode } from "@/utils/raven/sso-code";
import { getRavenIdentities } from "@/utils/raven/sso-identities";
import { POST as ravenSignOut } from "@/app/api/raven/sign-out/route";

const secret = process.env.RAVEN_SSO_SECRET as string;
const userId = "raven-sign-in-db-user";
const otherUserId = "raven-sign-in-db-other";
const imapUserId = "raven-sign-in-db-imap";
const googleUserId = "raven-sign-in-db-google";
const userIds = [userId, otherUserId, imapUserId, googleUserId];
const verifier = "v".repeat(43);
const challenge = createHash("sha256").update(verifier).digest("base64url");
const userAgent = "raven-sign-in-db-agent";

async function signIn(id: string) {
  const context = await betterAuthConfig.$context;
  return context.internalAdapter.createSession(id, false, {
    ipAddress: "198.51.100.7",
    userAgent,
  });
}

function signedSignOut(assertion: string) {
  const raw = JSON.stringify({ assertion });
  return new NextRequest("http://localhost/api/raven/sign-out", {
    method: "POST",
    body: raw,
    headers: {
      "content-type": "application/json",
      "content-length": String(Buffer.byteLength(raw)),
      "x-raven-signature": createHmac("sha256", secret)
        .update(raw)
        .digest("base64url"),
    },
  });
}

const callSignOut = (assertion: string) =>
  ravenSignOut(signedSignOut(assertion), { params: Promise.resolve({}) });

async function cleanUp() {
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  await prisma.verificationToken.deleteMany({
    where: {
      OR: [
        { identifier: { startsWith: "raven-code:" } },
        {
          token: {
            in: [
              "raven-db-expired-raven",
              "raven-db-fresh-raven",
              "raven-db-expired-mobile",
              "raven-db-expired-other",
            ],
          },
        },
      ],
    },
  });
}

describe.skipIf(!process.env.RUN_DB_TESTS)(
  "raven sign-in codes and sign-out (real database)",
  () => {
    beforeEach(async () => {
      await cleanUp();
      await prisma.user.createMany({
        data: [
          { id: userId, email: "raven-sign-in@example.test" },
          { id: otherUserId, email: "raven-sign-in-other@example.test" },
        ],
      });
    });

    afterAll(cleanUp);

    it("two uses at once give one answer", async () => {
      const code = await createRavenCode({
        userId,
        sessionId: "sess-race",
        codeChallenge: challenge,
      });
      const results = await Promise.all([
        consumeRavenCode({ code, codeVerifier: verifier }),
        consumeRavenCode({ code, codeVerifier: verifier }),
      ]);
      const winners = results.filter((result) => result !== null);
      expect(winners).toHaveLength(1);
      expect(winners[0]).toEqual({ userId, sessionId: "sess-race" });
      expect(
        await prisma.verificationToken.count({
          where: { identifier: { startsWith: "raven-code:" } },
        }),
      ).toBe(0);
    });

    it("an expired code gives nothing", async () => {
      const code = await createRavenCode({
        userId,
        sessionId: "sess-expired",
        codeChallenge: challenge,
      });
      await prisma.verificationToken.updateMany({
        where: { identifier: { startsWith: "raven-code:" } },
        data: { expires: new Date(Date.now() - 1000) },
      });
      expect(
        await consumeRavenCode({ code, codeVerifier: verifier }),
      ).toBeNull();
    });

    it("the sweep removes only expired raven-code rows", async () => {
      const past = new Date(Date.now() - 60_000);
      const future = new Date(Date.now() + 60_000);
      await prisma.verificationToken.createMany({
        data: [
          {
            token: "raven-db-expired-raven",
            identifier: "raven-code:{}",
            expires: past,
          },
          {
            token: "raven-db-fresh-raven",
            identifier: "raven-code:{}",
            expires: future,
          },
          {
            token: "raven-db-expired-mobile",
            identifier: "mobile-auth-code:{}",
            expires: past,
          },
          {
            token: "raven-db-expired-other",
            identifier: "email-otp-cooldown",
            expires: past,
          },
        ],
      });

      await createRavenCode({
        userId,
        sessionId: "sess-sweep",
        codeChallenge: challenge,
      });

      const remaining = await prisma.verificationToken.findMany({
        where: {
          token: {
            in: [
              "raven-db-expired-raven",
              "raven-db-fresh-raven",
              "raven-db-expired-mobile",
              "raven-db-expired-other",
            ],
          },
        },
        select: { token: true },
      });
      expect(remaining.map((row) => row.token).sort()).toEqual([
        "raven-db-expired-mobile",
        "raven-db-expired-other",
        "raven-db-fresh-raven",
      ]);
    });

    it("sign-out removes one session and writes one log row", async () => {
      const here = await signIn(userId);
      const other = await signIn(userId);
      const assertion = createRavenAssertion({
        user: { id: userId, email: "raven-sign-in@example.test" },
        sid: here.id,
        secret,
      });

      const res = await callSignOut(assertion);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ signedOut: true });

      expect(
        await prisma.session.findUnique({ where: { id: here.id } }),
      ).toBeNull();
      expect(
        await prisma.session.findUnique({ where: { id: other.id } }),
      ).not.toBeNull();
      const logs = await prisma.signInLog.findMany({
        where: { userId, event: "SIGNED_OUT_ELSEWHERE" },
      });
      expect(logs).toHaveLength(1);
      expect(logs[0].sessionHash).toBe(hashSessionToken(here.token));
      expect(
        await prisma.signInLog.count({ where: { userId, event: "SIGNED_IN" } }),
      ).toBe(2);
    });

    it("sign-out of a session that ran out writes nothing", async () => {
      const ranOut = await signIn(userId);
      await prisma.session.update({
        where: { id: ranOut.id },
        data: { expires: new Date(Date.now() - 1000) },
      });
      const assertion = createRavenAssertion({
        user: { id: userId, email: "raven-sign-in@example.test" },
        sid: ranOut.id,
        secret,
      });

      const res = await callSignOut(assertion);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ signedOut: true });

      expect(
        await prisma.session.findUnique({ where: { id: ranOut.id } }),
      ).not.toBeNull();
      expect(
        await prisma.signInLog.count({
          where: { userId, event: "SIGNED_OUT_ELSEWHERE" },
        }),
      ).toBe(0);
      expect(
        await prisma.signInLog.count({ where: { userId, event: "SIGNED_IN" } }),
      ).toBe(1);
    });

    it("sign-out never touches another person's session", async () => {
      const theirs = await signIn(otherUserId);
      const assertion = createRavenAssertion({
        user: { id: userId, email: "raven-sign-in@example.test" },
        sid: theirs.id,
        secret,
      });

      const res = await callSignOut(assertion);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ signedOut: true });
      expect(
        await prisma.session.findUnique({ where: { id: theirs.id } }),
      ).not.toBeNull();
      expect(
        await prisma.signInLog.count({
          where: { userId: otherUserId, event: "SIGNED_OUT_ELSEWHERE" },
        }),
      ).toBe(0);
      expect(
        await prisma.signInLog.count({
          where: { userId: otherUserId, event: "SIGNED_IN" },
        }),
      ).toBe(1);
    });

    it("an IMAP mailbox at the person's own address proves no identity", async () => {
      const imapEmail = "raven-sign-in-imap@example.test";
      const googleEmail = "raven-sign-in-google@example.test";
      await prisma.user.createMany({
        data: [
          { id: imapUserId, email: imapEmail },
          { id: googleUserId, email: googleEmail },
        ],
      });
      // The Account row saveImapMailbox writes: provider imap, keyed on the address.
      await prisma.emailAccount.create({
        data: {
          email: imapEmail,
          name: null,
          user: { connect: { id: imapUserId } },
          account: {
            create: {
              userId: imapUserId,
              provider: "imap",
              providerAccountId: imapEmail,
              type: "imap",
            },
          },
        },
      });
      const googleAccount = await prisma.account.create({
        data: {
          userId: googleUserId,
          provider: "google",
          providerAccountId: "raven-sign-in-google-sub",
        },
      });
      await prisma.emailAccount.create({
        data: {
          email: googleEmail,
          userId: googleUserId,
          accountId: googleAccount.id,
        },
      });

      expect(await getRavenIdentities(imapUserId, imapEmail)).toEqual([]);
      expect(await getRavenIdentities(googleUserId, googleEmail)).toEqual([
        {
          provider: "google",
          subject: "raven-sign-in-google-sub",
          tenant: "",
        },
      ]);
    });
  },
);
