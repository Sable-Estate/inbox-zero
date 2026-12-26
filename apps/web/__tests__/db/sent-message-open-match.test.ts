import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/prisma";
import { env } from "@/env";
import { createTestLogger } from "@/__tests__/helpers";
import {
  createMockEmailProvider,
  getMockParsedMessage,
} from "@/__tests__/mocks/email-provider.mock";
import {
  isSentMessageOpenTokenOfMailbox,
  recordSentMessageOpen,
} from "@/utils/email/sent-message-open/sent-message-open.server";
import { matchSentMessageOpen } from "@/utils/email/sent-message-open/sent-message-open-match.server";
import { issueSentMessageOpenAddress } from "@/utils/email/sent-message-open/sent-message-open-address.server";
import { processHistoryItem } from "@/utils/webhook/process-history-item";
import { verifyOutlookAddInToken } from "@/utils/mail-add-ins/outlook-token";
import { POST as outlookToken } from "@/app/api/mail-add-ins/outlook/token/route";
import type { ParsedMessage } from "@/utils/types";

vi.mock("server-only", () => ({}));
vi.mock("@/env", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/env")>();
  return {
    ...original,
    env: new Proxy(original.env, {
      get: (target, key) =>
        key === "MICROSOFT_ADDIN_CLIENT_ID"
          ? "11111111-2222-3333-4444-555555555555"
          : Reflect.get(target, key),
    }),
  };
});
vi.mock("@/utils/mail-add-ins/outlook-token", () => ({
  verifyOutlookAddInToken: vi.fn(),
}));

const logger = createTestLogger();
const PERSON_AGENT = "Mozilla/5.0 (Windows NT 10.0) Outlook/16.0";
const MINUTE = 60_000;

const people = {
  a: { userId: "match-user-a", mailbox: "match-mailbox-a", oid: "match-oid-a" },
  b: { userId: "match-user-b", mailbox: "match-mailbox-b", oid: "match-oid-b" },
};

describe.skipIf(!process.env.RUN_DB_TESTS)(
  "read status for mail written in the mail app (real database)",
  { timeout: 60_000 },
  () => {
    beforeEach(async () => {
      await cleanup();
      for (const [name, person] of Object.entries(people)) {
        await prisma.user.create({
          data: { id: person.userId, email: `${name}-owner@example.com` },
        });
        const account = await prisma.account.create({
          data: {
            userId: person.userId,
            provider: "microsoft",
            providerAccountId: person.oid,
          },
        });
        await prisma.emailAccount.create({
          data: {
            id: person.mailbox,
            accountId: account.id,
            userId: person.userId,
            email: `${name}-mailbox@example.com`,
            sentMessageOpenTrackingChoice: true,
          },
        });
      }
    });

    afterAll(async () => {
      await cleanup();
      await prisma.$disconnect();
    });

    it("gives the sender's own token a row, tied to the message and its date", async () => {
      const token = await tokenFor("a");
      await match("a", message({ id: "m1", html: pixel(token) }));

      const row = await prisma.sentMessageOpen.findUnique({ where: { token } });
      expect(row).toMatchObject({
        emailAccountId: people.a.mailbox,
        messageId: "m1",
        threadId: "t1",
        firstOpenedAt: null,
        openCount: 0,
      });
      expect(row?.createdAt.toISOString()).toBe(SENT_AT.toISOString());
    });

    it("saves nothing while writing: an unsent draft leaves no row", async () => {
      await tokenFor("a");
      expect(await prisma.sentMessageOpen.count()).toBe(0);
    });

    it("takes only the new token when an older one is quoted", async () => {
      const older = await tokenFor("a");
      await match("a", message({ id: "m1", html: pixel(older) }));
      const fresh = await tokenFor("a");
      await match(
        "a",
        message({ id: "m2", html: pixel(fresh) + quote(pixel(older)) }),
      );

      const rows = await prisma.sentMessageOpen.findMany({
        orderBy: { messageId: "asc" },
      });
      expect(rows.map((r) => [r.messageId, r.token === fresh])).toEqual([
        ["m1", false],
        ["m2", true],
      ]);
    });

    it("makes one row when the same message arrives twice, also at once", async () => {
      const token = await tokenFor("a");
      const sent = message({ id: "m1", html: pixel(token) });
      await Promise.all([match("a", sent), match("a", sent), match("a", sent)]);
      await match("a", sent);
      expect(await prisma.sentMessageOpen.count()).toBe(1);
    });

    it("B's reply that quotes A's token, before A's row exists, gives B nothing", async () => {
      const tokenOfA = await tokenFor("a");
      const reply = message({
        id: "b-reply",
        threadId: "shared-thread",
        html: `<p>Thanks</p>${quote(pixel(tokenOfA))}`,
      });

      await match("b", reply);
      expect(await prisma.sentMessageOpen.count()).toBe(0);

      // A's own mail arrives afterwards and is claimed by A alone.
      await match(
        "a",
        message({
          id: "a-sent",
          threadId: "shared-thread",
          html: pixel(tokenOfA),
        }),
      );
      await match("b", reply);

      const rows = await prisma.sentMessageOpen.findMany();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        emailAccountId: people.a.mailbox,
        messageId: "a-sent",
      });
    });

    it("B's reply, received in A's mailbox, never becomes A's read status", async () => {
      const tokenOfA = await tokenFor("a");
      const reply = message({
        id: "b-reply",
        threadId: "shared-thread",
        html: `<p>Thanks</p>${quote(pixel(tokenOfA))}`,
      });

      // The mail A got is received mail, not sent mail.
      await processHistoryItem(
        { messageId: reply.id, message: reply },
        {
          provider: createMockEmailProvider({
            isSentMessage: vi.fn().mockReturnValue(false),
          }),
          matchingOnly: true,
          hasAutomationRules: false,
          hasAiAccess: true,
          rules: [],
          emailAccount: await shared("a"),
          logger,
        },
      );

      expect(await prisma.sentMessageOpen.count()).toBe(0);
    });

    it("B's sign-in gets a picture address of B, which A's mailbox does not take", async () => {
      vi.mocked(verifyOutlookAddInToken).mockResolvedValue({
        oid: people.b.oid,
      });
      const response = await outlookToken(
        new Request("https://app.example.com/api/mail-add-ins/outlook/token", {
          method: "POST",
          headers: { authorization: "Bearer made-up" },
        }),
      );
      expect(response.status).toBe(200);
      const token = (await response.text()).split("/t/")[1];
      expect(isSentMessageOpenTokenOfMailbox(token, people.b.mailbox)).toBe(
        true,
      );
      expect(isSentMessageOpenTokenOfMailbox(token, people.a.mailbox)).toBe(
        false,
      );

      await match("a", message({ id: "a-sent", html: pixel(token) }));
      expect(await prisma.sentMessageOpen.count()).toBe(0);
    });

    it("answers nothing for an unknown sign-in", async () => {
      vi.mocked(verifyOutlookAddInToken).mockResolvedValue({
        oid: "nobody-has-this",
      });
      const response = await outlookToken(
        new Request("https://app.example.com/api/mail-add-ins/outlook/token", {
          method: "POST",
          headers: { authorization: "Bearer made-up" },
        }),
      );
      expect(response.status).toBe(204);
    });

    it("counts no load before the row exists and counts one after it", async () => {
      const token = await tokenFor("a");

      await recordSentMessageOpen(token, load("GET", PERSON_AGENT));
      expect(await prisma.sentMessageOpen.count()).toBe(0);

      await match("a", message({ id: "m1", html: pixel(token) }));
      expect(
        (await prisma.sentMessageOpen.findUnique({ where: { token } }))
          ?.firstOpenedAt,
      ).toBeNull();

      const loadedAt = new Date();
      await recordSentMessageOpen(token, load("GET", PERSON_AGENT, loadedAt));
      const row = await prisma.sentMessageOpen.findUnique({ where: { token } });
      expect(row?.firstOpenedAt?.getTime()).toBe(loadedAt.getTime());
      expect(row?.openCount).toBe(1);
    });

    it("hands out no picture and matches nothing when read status is off", async () => {
      const token = await tokenFor("a");
      await prisma.emailAccount.update({
        where: { id: people.a.mailbox },
        data: { sentMessageOpenTrackingChoice: false },
      });

      expect(await issueSentMessageOpenAddress(people.a.mailbox)).toBeNull();
      await match("a", message({ id: "m1", html: pixel(token) }));
      expect(await prisma.sentMessageOpen.count()).toBe(0);
    });

    it("lets a mailbox without rules through for matching only, and starts no other step", async () => {
      const token = await tokenFor("a");
      const sent = message({ id: "m1", html: pixel(token) });
      const provider = createMockEmailProvider({
        isSentMessage: vi.fn().mockReturnValue(true),
      });
      await processHistoryItem(
        { messageId: sent.id, message: sent },
        {
          provider,
          matchingOnly: true,
          hasAutomationRules: false,
          hasAiAccess: true,
          rules: [],
          emailAccount: await shared("a"),
          logger,
        },
      );

      expect(await prisma.sentMessageOpen.count()).toBe(1);
      expect(await prisma.executedRule.count()).toBe(0);
    });
  },
);

const SENT_AT = new Date(Date.now() - 10 * MINUTE);

async function tokenFor(name: "a" | "b") {
  const address = await issueSentMessageOpenAddress(people[name].mailbox);
  return (address as string).split("/t/")[1];
}

function match(name: "a" | "b", sent: ParsedMessage) {
  return matchSentMessageOpen({
    emailAccountId: people[name].mailbox,
    message: sent,
    logger,
  });
}

async function shared(name: "a" | "b") {
  const row = await prisma.emailAccount.findUniqueOrThrow({
    where: { id: people[name].mailbox },
  });
  return {
    ...row,
    account: { provider: "microsoft" },
  } as never;
}

function pixel(token: string) {
  return `<img src="${new URL(env.NEXT_PUBLIC_BASE_URL).origin}/t/${token}" width="1" height="1" alt="">`;
}

function quote(html: string) {
  return `<blockquote>${html}</blockquote>`;
}

function message({
  id,
  html,
  threadId = "t1",
}: {
  id: string;
  html: string;
  threadId?: string;
}) {
  return getMockParsedMessage({
    id,
    threadId,
    internalDate: String(SENT_AT.getTime()),
    textHtml: `<html><body>${html}</body></html>`,
  });
}

function load(method: string, userAgent: string, loadedAt = new Date()) {
  return { method, userAgent, loadedAt };
}

async function cleanup() {
  const mailboxes = Object.values(people).map((p) => p.mailbox);
  await prisma.sentMessageOpen.deleteMany({
    where: { emailAccountId: { in: mailboxes } },
  });
  await prisma.emailAccount.deleteMany({ where: { id: { in: mailboxes } } });
  await prisma.account.deleteMany({
    where: { userId: { in: Object.values(people).map((p) => p.userId) } },
  });
  await prisma.user.deleteMany({
    where: { id: { in: Object.values(people).map((p) => p.userId) } },
  });
}
