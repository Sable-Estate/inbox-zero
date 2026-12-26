import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/prisma";
import {
  createSentFileLink,
  createSentFileLinkToken,
  recordSentFileOpening,
  tieSentFileLinks,
} from "@/utils/email/sent-file-link/sent-file-link.server";
import { createTestLogger } from "@/__tests__/helpers";

vi.mock("server-only", () => ({}));

// Needs the database with all migrations applied (see __tests__/db/README.md).
describe.skipIf(!process.env.RUN_DB_TESTS)(
  "sent file links (real database)",
  { timeout: 30_000 },
  () => {
    const logger = createTestLogger();
    const emails = ["file-link-a@example.com", "file-link-b@example.com"];
    const PERSON = "Mozilla/5.0 (X11) Browser/1.0";
    const sentAt = new Date("2026-12-26T12:00:00.000Z");
    const after = (seconds: number) =>
      new Date(sentAt.getTime() + seconds * 1000);
    let a: Seed;
    let b: Seed;

    type Seed = { userId: string; emailAccountId: string };

    beforeEach(async () => {
      await prisma.user.deleteMany({ where: { email: { in: emails } } });
      a = await seedUser(emails[0]);
      b = await seedUser(emails[1]);
    });

    afterAll(async () => {
      await prisma.user.deleteMany({ where: { email: { in: emails } } });
    });

    it("stores one row however often the link is made, and hands out our address", async () => {
      const make = () =>
        createSentFileLink({
          ...a,
          shareId: "shareA1",
          providerUrl: "https://drive.example.com/s/shareA1",
          logger,
        });
      const first = await make();
      const second = await make();

      expect(first).toContain(`/f/${createSentFileLinkToken("shareA1")}`);
      expect(second).toBe(first);
      expect(
        await prisma.sentFileLink.count({ where: { shareId: "shareA1" } }),
      ).toBe(1);
    });

    it("hands out the provider's link when the switch is off", async () => {
      await prisma.emailAccount.update({
        where: { id: a.emailAccountId },
        data: { sentMessageOpenTrackingChoice: false },
      });
      const url = await createSentFileLink({
        ...a,
        shareId: "shareOff",
        providerUrl: "https://drive.example.com/s/shareOff",
        logger,
      });
      expect(url).toBe("https://drive.example.com/s/shareOff");
      expect(
        await prisma.sentFileLink.count({ where: { shareId: "shareOff" } }),
      ).toBe(0);
    });

    it("counts the opening of a tied link once, and not early, by the sender, or after the switch was turned off", async () => {
      const { token } = await tiedLink(a, "shareA2", "thread-1");

      await open(token, after(2));
      expect(await readLink("shareA2")).toMatchObject({ openCount: 0 });
      await open(token, after(60), { signedInUserId: a.userId });
      expect(await readLink("shareA2")).toMatchObject({ openCount: 0 });

      await open(token, after(60));
      expect(await readLink("shareA2")).toMatchObject({
        openCount: 1,
        firstOpenedAt: after(60),
      });

      await prisma.emailAccount.update({
        where: { id: a.emailAccountId },
        data: { sentMessageOpenTrackingChoice: false },
      });
      await open(token, after(600));
      expect(await readLink("shareA2")).toMatchObject({ openCount: 1 });
    });

    it("does not count before the link is tied to an email", async () => {
      const token = createSentFileLinkToken("shareA3");
      await prisma.sentFileLink.create({ data: { shareId: "shareA3", ...a } });
      await open(token, after(60));
      expect(await readLink("shareA3")).toMatchObject({ openCount: 0 });
    });

    it("keeps the first email on a quote in the same conversation and stops counting in another", async () => {
      const { token, row } = await tiedLink(a, "shareA4", "thread-1");
      const sameThread = await sentRow(a, "thread-1");
      await tie(sameThread.token, token);
      expect(await readLink("shareA4")).toMatchObject({
        sentMessageOpenId: row.id,
        leftConversationAt: null,
      });

      const otherThread = await sentRow(a, "thread-2");
      await tie(otherThread.token, token);
      expect((await readLink("shareA4"))?.leftConversationAt).not.toBeNull();
      await open(token, after(60));
      expect(await readLink("shareA4")).toMatchObject({ openCount: 0 });
    });

    it("starts a link without the opening of an email that is gone", async () => {
      const first = await tiedLink(a, "shareA6", "thread-1");
      await open(first.token, after(60));
      expect(await readLink("shareA6")).toMatchObject({ openCount: 1 });

      await prisma.sentMessageOpen.delete({ where: { id: first.row.id } });
      const second = await sentRow(a, "thread-1");
      await tie(second.token, first.token);

      expect(await readLink("shareA6")).toMatchObject({
        sentMessageOpenId: second.row.id,
        openCount: 0,
        firstOpenedAt: null,
        lastOpenedAt: null,
      });
    });

    it("never ties or counts another user's link", async () => {
      const mine = await tiedLink(a, "shareA5", "thread-1");
      const theirs = await sentRow(b, "thread-9");
      await tie(theirs.token, mine.token);
      expect(await readLink("shareA5")).toMatchObject({
        sentMessageOpenId: mine.row.id,
        leftConversationAt: null,
      });

      const own = await prisma.sentFileLink.create({
        data: { shareId: "shareB1", ...b },
      });
      const aRow = await sentRow(a, "thread-3");
      await tie(aRow.token, createSentFileLinkToken("shareB1"));
      expect(
        (await prisma.sentFileLink.findUnique({ where: { id: own.id } }))
          ?.sentMessageOpenId,
      ).toBeNull();
    });

    it("shows a mailbox's file openings only to that user", async () => {
      const { token, row } = await tiedLink(a, "shareA6", "thread-1");
      await open(token, after(60));

      const mine = await openingsFor(a.emailAccountId);
      expect(mine.map((r) => r.id)).toEqual([row.id]);
      expect(mine[0].fileLinks).toHaveLength(1);
      expect(await openingsFor(b.emailAccountId)).toEqual([]);
    });

    it("is deleted with the mailbox", async () => {
      await tiedLink(a, "shareA7", "thread-1");
      await prisma.emailAccount.delete({ where: { id: a.emailAccountId } });
      expect(
        await prisma.sentFileLink.count({ where: { shareId: "shareA7" } }),
      ).toBe(0);
    });

    async function seedUser(email: string): Promise<Seed> {
      const user = await prisma.user.create({ data: { email } });
      const account = await prisma.account.create({
        data: {
          userId: user.id,
          provider: "google",
          providerAccountId: `provider-${email}`,
          type: "oauth",
        },
      });
      const emailAccount = await prisma.emailAccount.create({
        data: {
          accountId: account.id,
          email,
          userId: user.id,
          sentMessageOpenTrackingChoice: true,
        },
      });
      return { userId: user.id, emailAccountId: emailAccount.id };
    }

    async function sentRow(seed: Seed, threadId: string) {
      const token = `row-${Math.random().toString(36).slice(2, 12)}`;
      const row = await prisma.sentMessageOpen.create({
        data: {
          token,
          emailAccountId: seed.emailAccountId,
          threadId,
          messageId: `m-${token}`,
          createdAt: new Date(sentAt.getTime() - 1000),
          sentAt,
        },
      });
      return { token, row };
    }

    async function tiedLink(seed: Seed, shareId: string, threadId: string) {
      await createSentFileLink({
        ...seed,
        shareId,
        providerUrl: `https://drive.example.com/s/${shareId}`,
        logger,
      });
      const { token: rowToken, row } = await sentRow(seed, threadId);
      const token = createSentFileLinkToken(shareId);
      await tie(rowToken, token);
      return { token, row };
    }

    function tie(rowToken: string, linkToken: string) {
      return tieSentFileLinks({
        html: `<a href="${new URL(`/f/${linkToken}`, process.env.NEXT_PUBLIC_BASE_URL || "http://localhost:3000")}">file</a>`,
        sentMessageOpenToken: rowToken,
        logger,
      });
    }

    function open(
      token: string,
      loadedAt: Date,
      extra: { signedInUserId?: string } = {},
    ) {
      return recordSentFileOpening({
        token,
        userAgent: PERSON,
        loadedAt,
        signedInUserId: extra.signedInUserId ?? null,
      });
    }

    function readLink(shareId: string) {
      return prisma.sentFileLink.findUnique({ where: { shareId } });
    }

    // The query behind app/api/user/sent-message-opens, for one mailbox.
    function openingsFor(emailAccountId: string) {
      return prisma.sentMessageOpen.findMany({
        where: { emailAccountId, messageId: { not: null } },
        select: {
          id: true,
          fileLinks: {
            where: {
              leftConversationAt: null,
              firstOpenedAt: { not: null },
              user: { emailAccounts: { some: { id: emailAccountId } } },
            },
            select: { openCount: true },
          },
        },
      });
    }
  },
);
