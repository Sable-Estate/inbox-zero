import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
  vi,
} from "vitest";
import { createTestLogger, getMockMessage } from "@/__tests__/helpers";

const RUN_DB_TESTS = process.env.RUN_DB_TESTS;

vi.mock("@/utils/reply-tracker/label-helpers", () => ({
  removeConflictingThreadStatusLabels: vi.fn().mockResolvedValue(true),
}));

describe.skipIf(!RUN_DB_TESTS)(
  "AI labels switch (real database)",
  { timeout: 30_000 },
  () => {
    let prisma: typeof import("@/utils/prisma").default;
    let clearAnsweredState: typeof import("@/utils/reply-tracker/clear-answered-state").clearAnsweredState;

    const logger = createTestLogger();
    const emails = ["ai-labels-a@example.com", "ai-labels-b@example.com"];
    let accountA: string;
    let accountB: string;

    const t0 = new Date("2026-12-01T10:00:00Z");
    const t1 = new Date("2026-12-01T12:00:00Z");
    const t2 = new Date("2026-12-01T14:00:00Z");

    beforeAll(async () => {
      prisma = (await import("@/utils/prisma")).default;
      ({ clearAnsweredState } = await import(
        "@/utils/reply-tracker/clear-answered-state"
      ));
    });

    afterAll(async () => {
      await prisma?.user.deleteMany({ where: { email: { in: emails } } });
    });

    beforeEach(async () => {
      await prisma.user.deleteMany({ where: { email: { in: emails } } });
      [accountA, accountB] = await Promise.all(emails.map(createAccount));
    });

    async function createAccount(email: string) {
      const user = await prisma.user.create({ data: { email } });
      const account = await prisma.account.create({
        data: {
          userId: user.id,
          provider: "google",
          providerAccountId: email,
          type: "oauth",
        },
      });
      const emailAccount = await prisma.emailAccount.create({
        data: { email, userId: user.id, accountId: account.id },
      });
      return emailAccount.id;
    }

    function tracker(
      emailAccountId: string,
      messageId: string,
      data: {
        type: "NEEDS_REPLY" | "AWAITING";
        sentAt: Date;
        threadId?: string;
        resolved?: boolean;
        followUpAppliedAt?: Date;
      },
    ) {
      return prisma.threadTracker.create({
        data: { emailAccountId, threadId: "t1", messageId, ...data },
      });
    }

    test("is on by default and off is stored for that mailbox only", async () => {
      const before = await prisma.emailAccount.findMany({
        where: { id: { in: [accountA, accountB] } },
        select: { aiLabelsEnabled: true },
      });
      expect(before.map((row) => row.aiLabelsEnabled)).toEqual([true, true]);

      await prisma.emailAccount.update({
        where: { id: accountA },
        data: { aiLabelsEnabled: false },
      });

      const a = await prisma.emailAccount.findUniqueOrThrow({
        where: { id: accountA },
        select: { aiLabelsEnabled: true },
      });
      const b = await prisma.emailAccount.findUniqueOrThrow({
        where: { id: accountB },
        select: { aiLabelsEnabled: true },
      });
      expect(a.aiLabelsEnabled).toBe(false);
      expect(b.aiLabelsEnabled).toBe(true);
    });

    test("the webhook and rule loaders read AI labels as on by default and off once switched off", async () => {
      const { getWebhookEmailAccount } = await import(
        "@/utils/webhook/validate-webhook-account"
      );
      const {
        getEmailAccountForRuleExecution,
        getEmailAccountWithAi,
        getEmailAccountWithAiAndTokens,
      } = await import("@/utils/user/get");

      const loadAll = async () => {
        const accounts = await Promise.all([
          getWebhookEmailAccount({ id: accountA }, logger),
          getEmailAccountWithAi({ emailAccountId: accountA }),
          getEmailAccountForRuleExecution({ emailAccountId: accountA }),
          getEmailAccountWithAiAndTokens({ emailAccountId: accountA }),
        ]);
        return accounts.map((account) => account?.aiLabelsEnabled);
      };

      expect(await loadAll()).toEqual([true, true, true, true]);

      await prisma.emailAccount.update({
        where: { id: accountA },
        data: { aiLabelsEnabled: false },
      });

      expect(await loadAll()).toEqual([false, false, false, false]);
    });

    test("an answer resolves only the older tracker of its own type, thread and mailbox", async () => {
      await tracker(accountA, "open-old", { type: "NEEDS_REPLY", sentAt: t0 });
      await tracker(accountA, "reminded", {
        type: "NEEDS_REPLY",
        sentAt: t0,
        resolved: true,
        followUpAppliedAt: t0,
      });
      await tracker(accountA, "resolved-plain", {
        type: "NEEDS_REPLY",
        sentAt: t0,
        resolved: true,
      });
      await tracker(accountA, "newer", { type: "NEEDS_REPLY", sentAt: t2 });
      await tracker(accountA, "other-type", { type: "AWAITING", sentAt: t0 });
      await tracker(accountA, "other-thread", {
        type: "NEEDS_REPLY",
        sentAt: t0,
        threadId: "t2",
      });
      await tracker(accountB, "other-mailbox", {
        type: "NEEDS_REPLY",
        sentAt: t0,
      });

      const answer = {
        ...getMockMessage({ id: "answer", threadId: "t1" }),
        internalDate: String(t1.getTime()),
      };

      const cleared = await clearAnsweredState({
        emailAccountId: accountA,
        message: answer,
        trackerType: "NEEDS_REPLY",
        provider: {} as never,
        logger,
      });
      expect(cleared).toBe(true);

      const rows = await prisma.threadTracker.findMany({
        select: { messageId: true, resolved: true },
      });
      const resolved = Object.fromEntries(
        rows.map((row) => [row.messageId, row.resolved]),
      );
      expect(resolved).toEqual({
        "open-old": true,
        reminded: true,
        "resolved-plain": true,
        newer: false,
        "other-type": false,
        "other-thread": false,
        "other-mailbox": false,
      });
    });
  },
);
