import { CONVERSATION_STATUS_TYPES } from "@/utils/reply-tracker/conversation-status-config";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/prisma";
import { createTestLogger } from "@/__tests__/helpers";
import { createEmailProvider } from "@/utils/email/provider";
import { bulkProcessInboxEmails } from "@/utils/ai/choose-rule/bulk-process-emails";
import { ensureEmailAccountsWatched } from "@/utils/email/watch-manager";
import {
  lookAtFirstMails,
  startRulesForMailbox,
} from "@/utils/rule/start-rules";
import { SystemType } from "@/generated/prisma/enums";

vi.mock("@/utils/email/provider", () => ({ createEmailProvider: vi.fn() }));
vi.mock("@/utils/ai/choose-rule/bulk-process-emails", () => ({
  bulkProcessInboxEmails: vi.fn(),
}));
const afterTasks = vi.hoisted(() => [] as Array<() => unknown>);
vi.mock("next/server", async (importActual) => ({
  ...(await importActual<typeof import("next/server")>()),
  after: (task: () => unknown) => {
    afterTasks.push(task);
  },
}));
vi.mock("@/utils/premium", () => ({
  getPremiumUserFilter: vi.fn(() => ({})),
  getUserTier: vi.fn(() => "PRO"),
  hasAiAccess: vi.fn(() => true),
  premiumEntitlementSelect: { id: true },
}));

const logger = createTestLogger();
const userId = "start-rules-user";
const FOUR = ["TO_REPLY", "AWAITING_REPLY", "FYI", "ACTIONED"];

describe.skipIf(!process.env.RUN_DB_TESTS)(
  "start rules (real database)",
  { timeout: 60_000 },
  () => {
    let failLabels = false;
    let failLabelsAfter = Number.POSITIVE_INFINITY;
    let onFirstLabel: (() => Promise<void>) | null = null;
    let labelCalls = 0;
    const watchEmails = vi.fn();

    beforeEach(async () => {
      await flushAfterTasks();
      await cleanup();
      failLabels = false;
      failLabelsAfter = Number.POSITIVE_INFINITY;
      onFirstLabel = null;
      labelCalls = 0;
      vi.mocked(bulkProcessInboxEmails).mockReset();
      watchEmails.mockReset();
      watchEmails.mockResolvedValue({
        expirationDate: new Date(Date.now() + 7 * 86_400_000),
      });
      vi.mocked(createEmailProvider).mockImplementation(
        async () =>
          ({
            name: "google",
            getAccessToken: () => "token",
            watchEmails,
            getLabelByName: async () => null,
            createLabel: async (name: string) => {
              labelCalls++;
              if (labelCalls === 1) await onFirstLabel?.();
              if (failLabels || labelCalls > failLabelsAfter)
                throw new Error("provider is down");
              return { id: `label-${name}`, name };
            },
          }) as never,
      );
      await prisma.user.create({
        data: { id: userId, email: "start-rules@example.com" },
      });
    });

    afterAll(async () => {
      await cleanup();
      await prisma.$disconnect();
    });

    it("gives a new mailbox four labelled rules without a draft action", async () => {
      const id = await createMailbox("a", null);
      await ensure({ userIds: [userId], logger });

      const rules = await getRules(id);
      expect(rules.map((r) => r.systemType).sort()).toEqual([...FOUR].sort());
      for (const rule of rules) {
        expect(rule.enabled).toBe(true);
        const types = rule.actions.map((a) => a.type);
        expect(types).toContain("LABEL");
        expect(types).not.toContain("DRAFT_EMAIL");
        expect(
          rule.actions.find((a) => a.type === "LABEL")?.labelId,
        ).toBeTruthy();
      }
      expect((await getMailbox(id)).startRulesAt).not.toBeNull();
      expectLooks(1);
      expect(bulkProcessInboxEmails).toHaveBeenCalledWith(
        expect.objectContaining({
          maxEmails: 20,
          skipArchive: true,
          skipDraftReplies: true,
        }),
      );
    });

    it("settles a mailbox with a rule of another system type", async () => {
      const id = await createMailbox("r", null);
      await prisma.rule.create({
        data: {
          emailAccountId: id,
          name: "Newsletter",
          systemType: SystemType.NEWSLETTER,
          instructions: "made-up instructions",
          actions: { create: [{ type: "LABEL" }] },
        },
      });
      await ensure({ userIds: [userId], logger });

      expect(await getRules(id)).toHaveLength(1);
      expect((await getMailbox(id)).startRulesAt).not.toBeNull();
      expectLooks(0);
    });

    it.each([
      "DRAFT_EMAIL",
      "SEND_EMAIL",
    ] as const)("settles a mailbox with its own %s rule: no rule, no look", async (actionType) => {
      const id = await createMailbox("m", null);
      await prisma.rule.create({
        data: {
          emailAccountId: id,
          name: "My own rule",
          instructions: "made-up instructions",
          enabled: false,
          actions: { create: [{ type: actionType }] },
        },
      });
      await ensure({ userIds: [userId], logger });
      await ensure({ userIds: null, logger });

      const rules = await getRules(id);
      expect(rules).toHaveLength(1);
      expect(rules[0].name).toBe("My own rule");
      expect((await getMailbox(id)).startRulesAt).not.toBeNull();
      expect(bulkProcessInboxEmails).not.toHaveBeenCalled();
    });

    it("finishes a start that stopped halfway and looks without drafts", async () => {
      const id = await createMailbox("n", null);
      for (const systemType of [SystemType.TO_REPLY, SystemType.FYI]) {
        await prisma.rule.create({
          data: {
            emailAccountId: id,
            name: systemType,
            systemType,
            instructions: "kept",
            enabled: true,
          },
        });
      }
      await ensure({ userIds: [userId], logger });

      const rules = await getRules(id);
      expect(rules.map((r) => r.systemType).sort()).toEqual([...FOUR].sort());
      expect(rules.find((r) => r.systemType === "TO_REPLY")?.instructions).toBe(
        "kept",
      );
      expectLooks(1);
      expect(bulkProcessInboxEmails).toHaveBeenCalledWith(
        expect.objectContaining({ skipDraftReplies: true }),
      );
    });

    it("leaves a rule that exists as it is, on or off", async () => {
      const id = await createMailbox("b", null);
      await prisma.rule.create({
        data: {
          emailAccountId: id,
          name: "To Reply",
          systemType: SystemType.TO_REPLY,
          instructions: "my own words",
          enabled: false,
          actions: { create: [{ type: "LABEL" }] },
        },
      });
      await startRulesForMailbox({
        emailAccountId: id,
        provider: "google",
        logger,
      });

      const rules = await getRules(id);
      expect(rules).toHaveLength(4);
      const toReply = rules.find((r) => r.systemType === "TO_REPLY");
      expect(toReply?.enabled).toBe(false);
      expect(toReply?.instructions).toBe("my own words");
      expect(toReply?.actions.map((a) => a.type)).toEqual(["LABEL"]);
    });

    it("does not bring back rules that were deleted or switched off", async () => {
      const id = await createMailbox("c", null);
      await ensure({ userIds: [userId], logger });
      await prisma.rule.deleteMany({
        where: { emailAccountId: id, systemType: "FYI" },
      });
      await prisma.rule.updateMany({
        where: { emailAccountId: id },
        data: { enabled: false },
      });

      await ensure({ userIds: null, logger });

      const rules = await getRules(id);
      expect(rules).toHaveLength(3);
      expect(rules.every((r) => !r.enabled)).toBe(true);
    });

    it("makes the rules and the look once when two runs start at once", async () => {
      const id = await createMailbox("d", null);
      await Promise.all([
        ensure({ userIds: [userId], logger }),
        ensure({ userIds: [userId], logger }),
      ]);

      expect(await getRules(id)).toHaveLength(4);
      expectLooks(1);
    });

    it("leaves the mailbox unmarked until its look is reached", async () => {
      const id = await createMailbox("p", null);
      const status = await startRulesForMailbox({
        emailAccountId: id,
        provider: "google",
        logger,
      });

      expect(status).toBe("started");
      expect(await getRules(id)).toHaveLength(4);
      expect((await getMailbox(id)).startRulesAt).toBeNull();

      await lookAtFirstMails({
        emailAccountId: id,
        provider: "google",
        logger,
      });
      expect((await getMailbox(id)).startRulesAt).not.toBeNull();
      expectLooks(1);
    });

    it("writes no rules once its time is up, and a later run makes each rule once", async () => {
      const id = await createMailbox("t", null);
      const controller = new AbortController();
      controller.abort();

      await expect(
        startRulesForMailbox({
          emailAccountId: id,
          provider: "google",
          logger,
          signal: controller.signal,
        }),
      ).rejects.toThrow();
      expect(await getRules(id)).toHaveLength(0);

      await ensure({ userIds: [userId], logger });
      await ensure({ userIds: [userId], logger });
      expect(await getRules(id)).toHaveLength(4);
    });

    it("settles a mailbox whose conversation rule has an action other than a label: no rule, no look", async () => {
      const id = await createMailbox("n", null);
      await prisma.rule.create({
        data: {
          emailAccountId: id,
          name: "To Reply",
          systemType: SystemType.TO_REPLY,
          instructions: "made-up instructions",
          actions: { create: [{ type: "LABEL" }, { type: "DRAFT_EMAIL" }] },
        },
      });
      await ensure({ userIds: [userId], logger });

      expect(await getRules(id)).toHaveLength(1);
      expect((await getMailbox(id)).startRulesAt).not.toBeNull();
      expect(bulkProcessInboxEmails).not.toHaveBeenCalled();
    });

    it("writes no rule when its time is up while the rule is being written", async () => {
      const id = await createMailbox("w", null);
      const controller = new AbortController();
      const original = prisma.rule.findFirst.bind(prisma.rule);
      const spy = vi
        .spyOn(prisma.rule, "findFirst")
        .mockImplementation(((args: { include?: unknown }) => {
          if (args?.include) controller.abort();
          return original(args as never);
        }) as never);
      try {
        await expect(
          startRulesForMailbox({
            emailAccountId: id,
            provider: "google",
            logger,
            signal: controller.signal,
          }),
        ).rejects.toThrow();
      } finally {
        spy.mockRestore();
      }
      expect(await getRules(id)).toHaveLength(0);
    });

    it("finishes a start that was cut off between two rules, and does not take the mailbox for one with its own rules", async () => {
      const id = await createMailbox("b", null);
      const controller = new AbortController();
      const original = prisma.rule.findFirst.bind(prisma.rule);
      let writes = 0;
      const spy = vi
        .spyOn(prisma.rule, "findFirst")
        .mockImplementation(((args: { include?: unknown }) => {
          if (args?.include && ++writes === 3) controller.abort();
          return original(args as never);
        }) as never);
      try {
        await expect(
          startRulesForMailbox({
            emailAccountId: id,
            provider: "google",
            logger,
            signal: controller.signal,
          }),
        ).rejects.toThrow();
      } finally {
        spy.mockRestore();
      }
      expect(await getRules(id)).toHaveLength(2);

      const status = await startRulesForMailbox({
        emailAccountId: id,
        provider: "google",
        logger,
      });

      expect(status).toBe("started");
      expect(await getRules(id)).toHaveLength(4);
      expect((await getMailbox(id)).startRulesAt).toBeNull();
    });

    it("leaves the mailbox for the next hour when its look is cut off", async () => {
      const id = await createMailbox("c", null);
      await startRulesForMailbox({
        emailAccountId: id,
        provider: "google",
        logger,
      });
      const controller = new AbortController();
      vi.mocked(bulkProcessInboxEmails).mockImplementationOnce(async () => {
        controller.abort();
        throw controller.signal.reason;
      });

      await expect(
        lookAtFirstMails({
          emailAccountId: id,
          provider: "google",
          logger,
          signal: controller.signal,
        }),
      ).rejects.toThrow();
      expect((await getMailbox(id)).startRulesAt).toBeNull();

      await ensure({ userIds: [userId], logger });
      expect((await getMailbox(id)).startRulesAt).not.toBeNull();
      expectLooks(2);
    });

    it("takes the mark back when the limit passes while the look is still hanging", async () => {
      const id = await createMailbox("h", null);
      await startRulesForMailbox({
        emailAccountId: id,
        provider: "google",
        logger,
      });
      const controller = new AbortController();
      vi.mocked(bulkProcessInboxEmails).mockImplementationOnce(
        () => new Promise<void>(() => {}),
      );
      const hanging = lookAtFirstMails({
        emailAccountId: id,
        provider: "google",
        logger,
        signal: controller.signal,
      }).catch(() => undefined);
      await vi.waitFor(async () =>
        expect((await getMailbox(id)).startRulesAt).not.toBeNull(),
      );

      controller.abort();

      await vi.waitFor(async () =>
        expect((await getMailbox(id)).startRulesAt).toBeNull(),
      );
      expect(hanging).toBeInstanceOf(Promise);
    });

    it("leaves a mark the person set meanwhile when its look is cut off", async () => {
      const id = await createMailbox("d", null);
      await startRulesForMailbox({
        emailAccountId: id,
        provider: "google",
        logger,
      });
      const controller = new AbortController();
      const chosen = new Date("2026-12-01T00:00:00Z");
      vi.mocked(bulkProcessInboxEmails).mockImplementationOnce(async () => {
        await prisma.emailAccount.update({
          where: { id },
          data: { startRulesAt: chosen },
        });
        controller.abort();
        throw controller.signal.reason;
      });

      await expect(
        lookAtFirstMails({
          emailAccountId: id,
          provider: "google",
          logger,
          signal: controller.signal,
        }),
      ).rejects.toThrow();
      expect((await getMailbox(id)).startRulesAt).toEqual(chosen);
    });

    it("looks with the four conversation rules only", async () => {
      const id = await createMailbox("v", null);
      await startRulesForMailbox({
        emailAccountId: id,
        provider: "google",
        logger,
      });
      await lookAtFirstMails({
        emailAccountId: id,
        provider: "google",
        logger,
      });

      expect(bulkProcessInboxEmails).toHaveBeenCalledWith(
        expect.objectContaining({ systemTypes: CONVERSATION_STATUS_TYPES }),
      );
    });

    it("does not look at mail with a rule the owner added after the start", async () => {
      const id = await createMailbox("q", null);
      await startRulesForMailbox({
        emailAccountId: id,
        provider: "google",
        logger,
      });
      await prisma.rule.create({
        data: {
          emailAccountId: id,
          name: "Forward invoices",
          instructions: "made-up instructions",
          actions: { create: [{ type: "FORWARD" }] },
        },
      });
      await lookAtFirstMails({
        emailAccountId: id,
        provider: "google",
        logger,
      });

      expect((await getMailbox(id)).startRulesAt).not.toBeNull();
      expectLooks(0);
    });

    it("marks nothing on a provider error and goes on at the next run", async () => {
      const id = await createMailbox("e", null);
      failLabels = true;
      await ensure({ userIds: [userId], logger });

      expect(await getRules(id)).toHaveLength(0);
      expect((await getMailbox(id)).startRulesAt).toBeNull();
      expect(bulkProcessInboxEmails).not.toHaveBeenCalled();

      failLabels = false;
      await ensure({ userIds: null, logger });

      expect(await getRules(id)).toHaveLength(4);
      expect((await getMailbox(id)).startRulesAt).not.toBeNull();
    });

    it("writes no rule when a label fails half-way, then makes all four", async () => {
      const id = await createMailbox("k", null);
      failLabelsAfter = 2;
      await ensure({ userIds: [userId], logger });

      expect(await getRules(id)).toHaveLength(0);
      expect((await getMailbox(id)).startRulesAt).toBeNull();

      failLabelsAfter = Number.POSITIVE_INFINITY;
      await ensure({ userIds: [userId], logger });
      expect(await getRules(id)).toHaveLength(4);
    });

    it("writes nothing when the onboarding settles the mailbox meanwhile", async () => {
      const id = await createMailbox("l", null);
      onFirstLabel = async () => {
        await prisma.emailAccount.update({
          where: { id },
          data: { startRulesAt: new Date() },
        });
      };
      await startRulesForMailbox({
        emailAccountId: id,
        provider: "google",
        logger,
      });

      expect(await getRules(id)).toHaveLength(0);
      expect(bulkProcessInboxEmails).not.toHaveBeenCalled();
    });

    it("keeps the rules made before a failure and makes only the rest", async () => {
      const id = await createMailbox("f", null);
      await prisma.rule.create({
        data: {
          emailAccountId: id,
          name: "FYI",
          systemType: SystemType.FYI,
          instructions: "kept",
          enabled: true,
        },
      });
      await startRulesForMailbox({
        emailAccountId: id,
        provider: "google",
        logger,
      });

      const rules = await getRules(id);
      expect(rules).toHaveLength(4);
      expect(rules.find((r) => r.systemType === "FYI")?.instructions).toBe(
        "kept",
      );
    });

    it("leaves a mailbox that existed before the migration alone", async () => {
      const id = await createMailbox("g", new Date("2026-01-01"));
      await ensure({ userIds: [userId], logger });

      expect(await getRules(id)).toHaveLength(0);
      expect(bulkProcessInboxEmails).not.toHaveBeenCalled();
    });

    it("leaves no mark and no listener when the mailbox cannot be found", async () => {
      const id = await createMailbox("g", null);
      vi.spyOn(prisma.emailAccount, "findUnique").mockResolvedValueOnce(null);
      const controller = new AbortController();
      const add = vi.spyOn(controller.signal, "addEventListener");
      await lookAtFirstMails({
        emailAccountId: id,
        provider: "google",
        logger,
        signal: controller.signal,
      });
      expect(add).not.toHaveBeenCalled();
      expect((await getMailbox(id)).startRulesAt).toBeNull();
      expectLooks(0);
    });

    it("does nothing for a disconnected mailbox", async () => {
      const id = await createMailbox("h", null, { disconnected: true });
      await ensure({ userIds: [userId], logger });

      expect(await getRules(id)).toHaveLength(0);
      expect((await getMailbox(id)).startRulesAt).toBeNull();
    });

    it("gives the second mailbox of the same person its own rules", async () => {
      const first = await createMailbox("i", null);
      await ensure({ userIds: [userId], logger });
      const second = await createMailbox("j", null);
      await ensure({ userIds: [userId], logger });

      expect(await getRules(first)).toHaveLength(4);
      expect(await getRules(second)).toHaveLength(4);
      expectLooks(2);
    });

    async function createMailbox(
      key: string,
      startRulesAt: Date | null,
      options: { disconnected?: boolean } = {},
    ) {
      const account = await prisma.account.create({
        data: {
          userId,
          provider: "google",
          providerAccountId: `start-rules-provider-${key}`,
          access_token: "made-up-access",
          refresh_token: "made-up-refresh",
          disconnectedAt: options.disconnected ? new Date() : null,
        },
      });
      const mailbox = await prisma.emailAccount.create({
        data: {
          accountId: account.id,
          userId,
          email: `start-rules-${key}@example.com`,
          startRulesAt,
          watchEmailsExpirationDate: new Date(Date.now() + 7 * 86_400_000),
        },
      });
      return mailbox.id;
    }
  },
);

// after() runs the look once the answer is out; the test lets it run here.
async function ensure(args: Parameters<typeof ensureEmailAccountsWatched>[0]) {
  await ensureEmailAccountsWatched(args);
  await flushAfterTasks();
}

async function flushAfterTasks() {
  while (afterTasks.length) {
    await Promise.all(afterTasks.splice(0).map((task) => task()));
  }
}

function expectLooks(count: number) {
  expect(bulkProcessInboxEmails).toHaveBeenCalledTimes(count);
}

function getRules(emailAccountId: string) {
  return prisma.rule.findMany({
    where: { emailAccountId },
    include: { actions: true },
  });
}

function getMailbox(id: string) {
  return prisma.emailAccount.findUniqueOrThrow({ where: { id } });
}

async function cleanup() {
  await prisma.user.deleteMany({ where: { id: userId } });
}
