import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
  vi,
} from "vitest";
import { createTestLogger } from "@/__tests__/helpers";
import {
  createMockEmailProvider,
  getMockParsedMessage,
} from "@/__tests__/mocks/email-provider.mock";
import type { EmailProvider } from "@/utils/email/types";
import type { ParsedMessage } from "@/utils/types";

const RUN_DB_TESTS = process.env.RUN_DB_TESTS;

// Only the mail provider, Redis, the session and the model layer are replaced.
// Every model call is counted, because some callers swallow its error.
const state = vi.hoisted(() => ({
  bypassPremium: true,
  modelCalls: 0,
  afterTasks: [] as (() => unknown)[],
  redis: new Map<string, unknown>(),
  session: null as null | { user: { id: string; email: string } },
}));

vi.mock("@/env", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/env")>();
  const env = new Proxy(original.env, {
    get: (target, key) =>
      key === "NEXT_PUBLIC_BYPASS_PREMIUM_CHECKS"
        ? state.bypassPremium
        : Reflect.get(target, key),
  });
  return { ...original, env };
});
vi.mock("next/server", async () => ({
  ...(await vi.importActual("next/server")),
  after: (task: () => unknown) => {
    state.afterTasks.push(task);
  },
}));
vi.mock("@/utils/redis", () => ({
  redis: {
    set: async (key: string, value: unknown, options?: { nx?: boolean }) => {
      if (options?.nx && state.redis.has(key)) return null;
      state.redis.set(key, value);
      return "OK";
    },
    get: async (key: string) => state.redis.get(key) ?? null,
    eval: async (_script: string, [key]: string[], [token]: string[]) => {
      if (state.redis.get(key) !== token) return 0;
      state.redis.delete(key);
      return 1;
    },
    exists: async () => 0,
    del: async (key: string) => (state.redis.delete(key) ? 1 : 0),
  },
}));
vi.mock("@/utils/llms", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/utils/llms")>();
  const counted = () => {
    state.modelCalls++;
    return Promise.reject(new Error("made-up model refusal"));
  };
  return {
    ...original,
    createGenerateObject: () => counted,
    createGenerateText: () => counted,
  };
});
vi.mock("@/utils/llms/model", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/utils/llms/model")>()),
  getModel: () => {
    state.modelCalls++;
    return {
      provider: "made-up",
      modelName: "made-up",
      model: {},
      fallbackModels: [],
    };
  },
}));
vi.mock("@/utils/decision-model/decision-model", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/utils/decision-model/decision-model")
  >()),
  getDecisionModelConfig: async () => {
    state.modelCalls++;
    return null;
  },
}));
vi.mock("@/utils/ai/choose-rule/analyze-sender-pattern", () => ({
  analyzeSenderPattern: vi.fn(),
}));
vi.mock("@/utils/auth", () => ({
  auth: async () => state.session,
}));
vi.mock("@/utils/email/provider", () => ({ createEmailProvider: vi.fn() }));
// Pushes and filing reach outside services, so they are only counted.
vi.mock("@/utils/otp-push", () => ({ sendOtpPushNotification: vi.fn() }));
vi.mock("@/utils/to-reply-push", () => ({
  sendToReplyPushNotification: vi.fn(),
}));
vi.mock("@/utils/drive/process-filing-attachments", () => ({
  processAttachmentsForFiling: vi.fn(),
}));
vi.mock("@/utils/ai/choose-rule/run-rules", async (importOriginal) => {
  const original =
    await importOriginal<typeof import("@/utils/ai/choose-rule/run-rules")>();
  return { ...original, runRules: vi.fn(original.runRules) };
});

const TO_REPLY = "label-to-reply";
const AWAITING = "label-awaiting";
const FOLLOW_UP = "label-follow-up";

describe.skipIf(!RUN_DB_TESTS)(
  "AI labels switch (real database)",
  { timeout: 30_000 },
  () => {
    let prisma: typeof import("@/utils/prisma").default;
    let clearAnsweredState: typeof import("@/utils/reply-tracker/clear-answered-state").clearAnsweredState;
    let processHistoryItem: typeof import("@/utils/webhook/process-history-item").processHistoryItem;
    let getWebhookEmailAccount: typeof import("@/utils/webhook/validate-webhook-account").getWebhookEmailAccount;
    let validateWebhookAccount: typeof import("@/utils/webhook/validate-webhook-account").validateWebhookAccount;
    let analyzeSenderPattern: typeof import("@/utils/ai/choose-rule/analyze-sender-pattern").analyzeSenderPattern;
    let createEmailProvider: typeof import("@/utils/email/provider").createEmailProvider;
    let SystemType: typeof import("@/generated/prisma/enums").SystemType;
    let ActionType: typeof import("@/generated/prisma/enums").ActionType;

    const logger = createTestLogger();
    const emails = ["ai-labels-a@example.com", "ai-labels-b@example.com"];
    const [ownEmail] = emails;
    const them = "pat@example.net";
    let accountA: string;
    let accountB: string;
    let mailbox: ReturnType<typeof createMailbox>;

    const t0 = new Date("2026-12-01T10:00:00Z");
    const t1 = new Date("2026-12-01T12:00:00Z");
    const t2 = new Date("2026-12-01T14:00:00Z");

    beforeAll(async () => {
      prisma = (await import("@/utils/prisma")).default;
      ({ clearAnsweredState } = await import(
        "@/utils/reply-tracker/clear-answered-state"
      ));
      ({ processHistoryItem } = await import(
        "@/utils/webhook/process-history-item"
      ));
      ({ getWebhookEmailAccount, validateWebhookAccount } = await import(
        "@/utils/webhook/validate-webhook-account"
      ));
      ({ analyzeSenderPattern } = await import(
        "@/utils/ai/choose-rule/analyze-sender-pattern"
      ));
      ({ createEmailProvider } = await import("@/utils/email/provider"));
      ({ SystemType, ActionType } = await import("@/generated/prisma/enums"));
    });

    afterAll(async () => {
      await prisma?.user.deleteMany({ where: { email: { in: emails } } });
    });

    beforeEach(async () => {
      vi.clearAllMocks();
      state.bypassPremium = true;
      state.modelCalls = 0;
      state.afterTasks = [];
      state.redis.clear();
      state.session = null;
      mailbox = createMailbox();
      vi.mocked(createEmailProvider).mockResolvedValue(mailbox.provider);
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
          access_token: "made-up-access",
          refresh_token: "made-up-refresh",
        },
      });
      const emailAccount = await prisma.emailAccount.create({
        data: { email, userId: user.id, accountId: account.id },
      });
      await prisma.rule.create({
        data: {
          emailAccountId: emailAccount.id,
          name: "To Reply",
          systemType: "TO_REPLY",
          instructions: "Mail I need to answer",
          actions: { create: { type: "LABEL", labelId: TO_REPLY } },
        },
      });
      await prisma.rule.create({
        data: {
          emailAccountId: emailAccount.id,
          name: "Awaiting Reply",
          systemType: "AWAITING_REPLY",
          instructions: "Mail I wait an answer to",
          actions: { create: { type: "LABEL", labelId: AWAITING } },
        },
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

    function trackerState(messageId: string) {
      return prisma.threadTracker
        .findFirstOrThrow({
          where: { emailAccountId: accountA, messageId },
          select: { resolved: true },
        })
        .then((row) => row.resolved);
    }

    function switchOff(emailAccountId = accountA) {
      return prisma.emailAccount.update({
        where: { id: emailAccountId },
        data: { aiLabelsEnabled: false },
      });
    }

    // A mail minutes old, so the webhook does not skip it as too old.
    function mail(
      id: string,
      {
        outbound = false,
        minutesAgo = 1,
        threadId = "t1",
        headers = {},
        ...rest
      }: {
        outbound?: boolean;
        minutesAgo?: number;
        threadId?: string;
        headers?: Partial<ParsedMessage["headers"]>;
      } & Omit<Partial<ParsedMessage>, "headers"> = {},
    ) {
      const date = new Date(Date.now() - minutesAgo * 60_000);
      return getMockParsedMessage({
        id,
        threadId,
        internalDate: String(date.getTime()),
        date: date.toISOString(),
        labelIds: outbound ? ["SENT"] : ["INBOX"],
        headers: {
          from: outbound ? ownEmail : them,
          to: outbound ? them : ownEmail,
          subject: "Made-up subject",
          date: date.toISOString(),
          "message-id": `<${id}@example.net>`,
          ...headers,
        },
        ...rest,
      });
    }

    // Through the real webhook loader and checks, as a Gmail or Outlook
    // notification reaches it.
    async function deliver(
      message: ParsedMessage,
      { isNewMessage }: { isNewMessage?: boolean } = {},
    ) {
      const loaded = await getWebhookEmailAccount({ id: accountA }, logger);
      const validated = await validateWebhookAccount(loaded, logger);
      if (!validated.success) throw new Error("account did not validate");
      const { emailAccount, hasAutomationRules, hasAiAccess, matchingOnly } =
        validated.data;
      await processHistoryItem(
        { messageId: message.id, threadId: message.threadId, message },
        {
          provider: mailbox.provider,
          isNewMessage,
          rules: emailAccount.rules,
          emailAccount,
          hasAutomationRules,
          hasAiAccess,
          matchingOnly,
          logger,
        },
      );
      const tasks = state.afterTasks;
      state.afterTasks = [];
      for (const task of tasks) await task();
    }

    test("is on by default and off is stored for that mailbox only", async () => {
      const before = await prisma.emailAccount.findMany({
        where: { id: { in: [accountA, accountB] } },
        select: { aiLabelsEnabled: true },
      });
      expect(before.map((row) => row.aiLabelsEnabled)).toEqual([true, true]);

      await switchOff();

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

      await switchOff();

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
      mailbox.put("t1", [TO_REPLY]);

      const answer = {
        ...getMockParsedMessage({ id: "answer", threadId: "t1" }),
        internalDate: String(t1.getTime()),
      };

      const cleared = await clearAnsweredState({
        emailAccountId: accountA,
        message: answer,
        trackerType: "NEEDS_REPLY",
        provider: mailbox.provider,
        logger,
      });
      expect(cleared).toBe("cleared");
      expect(mailbox.labels("t1")).toEqual([]);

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

    describe("conversation states with AI labels off, through processHistoryItem", () => {
      beforeEach(() => switchOff());

      test("Awaiting Reply, then their answer: the label goes and the tracker is resolved", async () => {
        await tracker(accountA, "asked", {
          type: "AWAITING",
          sentAt: minutesAgo(60),
        });
        mailbox.put("t1", [AWAITING]);

        await deliver(mail("their-answer"));

        expect(mailbox.labels("t1")).toEqual([]);
        expect(await trackerState("asked")).toBe(true);
        expect(state.modelCalls).toBe(0);
      });

      test("Awaiting Reply, then a follow-up reminder, then their answer: Awaiting Reply and Follow-up both go", async () => {
        await tracker(accountA, "asked", {
          type: "AWAITING",
          sentAt: minutesAgo(60),
          followUpAppliedAt: minutesAgo(30),
        });
        mailbox.put("t1", [AWAITING, FOLLOW_UP]);

        await deliver(mail("their-answer"));

        expect(mailbox.labels("t1")).toEqual([]);
        expect(await trackerState("asked")).toBe(true);
        expect(state.modelCalls).toBe(0);
      });

      test("a reminded conversation the follow-up code already resolved: their answer still removes Awaiting Reply", async () => {
        await tracker(accountA, "asked", {
          type: "AWAITING",
          sentAt: minutesAgo(60),
          followUpAppliedAt: minutesAgo(30),
          resolved: true,
        });
        await prisma.threadTracker.updateMany({
          where: { messageId: "asked" },
          data: { updatedAt: minutesAgo(20) },
        });
        mailbox.put("t1", [AWAITING]);

        await deliver(mail("their-answer"));

        expect(mailbox.labels("t1")).toEqual([]);
      });

      test("To Reply, then a second mail from them, then my answer: To Reply stays until I answer", async () => {
        await tracker(accountA, "first", {
          type: "NEEDS_REPLY",
          sentAt: minutesAgo(60),
        });
        mailbox.put("t1", [TO_REPLY]);

        await deliver(mail("second", { minutesAgo: 10 }));
        expect(mailbox.labels("t1")).toEqual([TO_REPLY]);
        expect(await trackerState("first")).toBe(false);

        await deliver(mail("my-answer", { outbound: true }));
        expect(mailbox.labels("t1")).toEqual([]);
        expect(await trackerState("first")).toBe(true);
        expect(state.modelCalls).toBe(0);
      });

      test("a second mail of mine in an Awaiting Reply conversation keeps Awaiting Reply", async () => {
        await tracker(accountA, "asked", {
          type: "AWAITING",
          sentAt: minutesAgo(60),
        });
        mailbox.put("t1", [AWAITING]);

        await deliver(mail("nudge", { outbound: true }));

        expect(mailbox.labels("t1")).toEqual([AWAITING]);
        expect(await trackerState("asked")).toBe(false);
      });

      test("a late, older mail of mine does not answer a newer To Reply", async () => {
        await tracker(accountA, "theirs", {
          type: "NEEDS_REPLY",
          sentAt: minutesAgo(5),
        });
        mailbox.put("t1", [TO_REPLY]);

        await deliver(mail("older", { outbound: true, minutesAgo: 30 }));

        expect(mailbox.labels("t1")).toEqual([TO_REPLY]);
        expect(await trackerState("theirs")).toBe(false);
      });

      test("an automatic answer from them keeps Awaiting Reply and Follow-up", async () => {
        await tracker(accountA, "asked", {
          type: "AWAITING",
          sentAt: minutesAgo(60),
          followUpAppliedAt: minutesAgo(30),
        });
        mailbox.put("t1", [AWAITING, FOLLOW_UP]);

        await deliver(
          mail("out-of-office", {
            headers: { "auto-submitted": "auto-replied" },
          }),
        );

        expect(mailbox.labels("t1")).toEqual([AWAITING, FOLLOW_UP]);
        expect(await trackerState("asked")).toBe(false);
      });

      test("an automatic answer of mine keeps To Reply", async () => {
        await tracker(accountA, "theirs", {
          type: "NEEDS_REPLY",
          sentAt: minutesAgo(60),
        });
        mailbox.put("t1", [TO_REPLY]);

        await deliver(
          mail("my-out-of-office", {
            outbound: true,
            headers: { "auto-submitted": "auto-replied" },
          }),
        );

        expect(mailbox.labels("t1")).toEqual([TO_REPLY]);
        expect(await trackerState("theirs")).toBe(false);
      });

      test("a failed-delivery notice keeps Awaiting Reply", async () => {
        await tracker(accountA, "asked", {
          type: "AWAITING",
          sentAt: minutesAgo(60),
        });
        mailbox.put("t1", [AWAITING]);

        await deliver(
          mail("bounce", {
            headers: {
              from: "mailer-daemon@example.net",
              "x-failed-recipients": them,
            },
          }),
        );

        expect(mailbox.labels("t1")).toEqual([AWAITING]);
        expect(await trackerState("asked")).toBe(false);
      });

      test("without a tracker an answer makes no provider label call", async () => {
        await deliver(mail("my-answer", { outbound: true }));
        await deliver(mail("their-answer"));

        expect(mailbox.provider.removeThreadLabels).not.toHaveBeenCalled();
        expect(mailbox.provider.getLabels).not.toHaveBeenCalled();
      });

      test("a failed label removal on my answer leaves To Reply open, and the retry clears it once", async () => {
        await tracker(accountA, "theirs", {
          type: "NEEDS_REPLY",
          sentAt: minutesAgo(60),
        });
        mailbox.put("t1", [TO_REPLY]);
        const answer = mail("my-answer", { outbound: true });

        mailbox.failRemoval = true;
        await expect(deliver(answer)).rejects.toThrow();
        expect(mailbox.labels("t1")).toEqual([TO_REPLY]);
        expect(await trackerState("theirs")).toBe(false);

        mailbox.failRemoval = false;
        await deliver(answer);
        expect(mailbox.labels("t1")).toEqual([]);
        expect(await trackerState("theirs")).toBe(true);

        vi.mocked(mailbox.provider.removeThreadLabels).mockClear();
        state.redis.clear();
        await deliver(answer);
        expect(mailbox.provider.removeThreadLabels).not.toHaveBeenCalled();
      });
      test("a failed label removal on their answer leaves Awaiting Reply open, and the retry clears it once", async () => {
        await tracker(accountA, "asked", {
          type: "AWAITING",
          sentAt: minutesAgo(60),
          followUpAppliedAt: minutesAgo(30),
        });
        mailbox.put("t1", [AWAITING]);
        const answer = mail("their-answer");

        mailbox.failRemoval = true;
        await expect(deliver(answer)).rejects.toThrow();
        expect(mailbox.labels("t1")).toEqual([AWAITING]);

        mailbox.failRemoval = false;
        await deliver(answer);
        expect(mailbox.labels("t1")).toEqual([]);
        expect(await trackerState("asked")).toBe(true);

        vi.mocked(mailbox.provider.removeThreadLabels).mockClear();
        await deliver(answer);
        expect(mailbox.provider.removeThreadLabels).not.toHaveBeenCalled();
      });

      const failures = {
        "the label helper reports failed": (box: typeof mailbox) => {
          box.failRemoval = true;
        },
        "the provider throws while the labels are listed": (
          box: typeof mailbox,
        ) => {
          vi.mocked(box.provider.getLabels).mockRejectedValueOnce(
            new Error("made-up rate limit"),
          );
        },
        "the provider throws while the label is read": (
          box: typeof mailbox,
        ) => {
          // A hidden label is missing from the list, so it is read by id.
          vi.mocked(box.provider.getLabels).mockResolvedValueOnce([]);
          vi.mocked(box.provider.getLabelById).mockRejectedValueOnce(
            new Error("made-up rate limit"),
          );
        },
      };
      const directions = {
        incoming: {
          trackerType: "AWAITING",
          statusLabel: AWAITING,
          outbound: false,
          sideEffectRuns: 1,
        },
        sent: {
          trackerType: "NEEDS_REPLY",
          statusLabel: TO_REPLY,
          outbound: true,
          sideEffectRuns: 0,
        },
      } as const;
      const cases = Object.entries(directions).flatMap(([direction, d]) =>
        [false, true].flatMap((reminded) =>
          Object.entries(failures).map(
            ([failure, fail]) =>
              [direction, reminded, failure, d, fail] as const,
          ),
        ),
      );

      test.each(
        cases,
      )("%s mail, reminded %s, %s: nothing changes, and the retry clears the label once with nothing run twice", async (_direction, reminded, _failure, d, fail) => {
        await prisma.emailAccount.update({
          where: { id: accountA },
          data: { filingEnabled: true, filingPrompt: "File the invoices" },
        });
        await tracker(accountA, "open", {
          type: d.trackerType,
          sentAt: minutesAgo(60),
          ...(reminded && { followUpAppliedAt: minutesAgo(30) }),
        });
        const startLabels = reminded
          ? [d.statusLabel, FOLLOW_UP]
          : [d.statusLabel];
        mailbox.put("t1", startLabels);
        const answer = mail("the-answer", {
          outbound: d.outbound,
          attachments: [
            {
              filename: "invoice.pdf",
              mimeType: "application/pdf",
              size: 10,
              attachmentId: "a1",
              headers: { "content-disposition": "attachment" } as never,
            },
          ],
        });
        const before = await prisma.threadTracker.findFirstOrThrow({
          where: { emailAccountId: accountA, messageId: "open" },
          select: { resolved: true, updatedAt: true },
        });

        fail(mailbox);
        await expect(deliver(answer, { isNewMessage: true })).rejects.toThrow();

        expect(mailbox.labels("t1")).toEqual(startLabels);
        expect(
          await prisma.threadTracker.findFirstOrThrow({
            where: { emailAccountId: accountA, messageId: "open" },
            select: { resolved: true, updatedAt: true },
          }),
        ).toEqual(before);

        mailbox.failRemoval = false;
        await deliver(answer, { isNewMessage: true });

        expect(mailbox.labels("t1")).toEqual([]);
        expect(await trackerState("open")).toBe(true);
        expect(
          mailbox.removed.filter((id) => id === d.statusLabel),
        ).toHaveLength(1);

        const { sendOtpPushNotification } = await import("@/utils/otp-push");
        const { sendToReplyPushNotification } = await import(
          "@/utils/to-reply-push"
        );
        const { processAttachmentsForFiling } = await import(
          "@/utils/drive/process-filing-attachments"
        );
        const { runRules } = await import("@/utils/ai/choose-rule/run-rules");
        expect({
          otpPush: vi.mocked(sendOtpPushNotification).mock.calls.length,
          filing: vi.mocked(processAttachmentsForFiling).mock.calls.length,
          rules: vi.mocked(runRules).mock.calls.length,
          replyPush: vi.mocked(sendToReplyPushNotification).mock.calls.length,
        }).toEqual({
          otpPush: d.sideEffectRuns,
          filing: d.sideEffectRuns,
          rules: d.sideEffectRuns,
          replyPush: d.sideEffectRuns,
        });

        // Delivered once more, the mail finds nothing left to clear.
        vi.mocked(mailbox.provider.removeThreadLabels).mockClear();
        state.redis.clear();
        await deliver(answer);
        expect(
          vi
            .mocked(mailbox.provider.removeThreadLabels)
            .mock.calls.filter(([, ids]) => ids.includes(d.statusLabel)),
        ).toEqual([]);
      });
    });

    describe("no model with AI labels off, through processHistoryItem", () => {
      beforeEach(() => switchOff());

      test("a new sender with automatic sender categories is not categorised", async () => {
        await prisma.emailAccount.update({
          where: { id: accountA },
          data: { autoCategorizeSenders: true },
        });

        await deliver(mail("from-new-sender", { threadId: "t-new" }));

        expect(state.modelCalls).toBe(0);
        expect(
          await prisma.newsletter.count({
            where: { emailAccountId: accountA },
          }),
        ).toBe(0);
      });

      test("a calendar invite gets the Calendar rule without starting sender analysis", async () => {
        const calendar = await prisma.rule.create({
          data: {
            emailAccountId: accountA,
            name: "Calendar",
            systemType: SystemType.CALENDAR,
            instructions: "Meeting invites",
            actions: {
              create: { type: ActionType.LABEL, label: "Calendar" },
            },
          },
        });

        await deliver(
          mail("invite", {
            threadId: "t-invite",
            attachments: [
              {
                filename: "invite.ics",
                mimeType: "text/calendar",
                size: 10,
                attachmentId: "a1",
                headers: {} as never,
              },
            ],
          }),
        );

        expect(state.modelCalls).toBe(0);
        expect(analyzeSenderPattern).not.toHaveBeenCalled();
        const executed = await prisma.executedRule.findFirst({
          where: { emailAccountId: accountA, messageId: "invite" },
          select: { ruleId: true },
        });
        expect(executed?.ruleId).toBe(calendar.id);
      });

      test("a carried Calendar rule and a carried label ask no model", async () => {
        const calendar = await prisma.rule.create({
          data: {
            emailAccountId: accountA,
            name: "Calendar",
            systemType: SystemType.CALENDAR,
            instructions: "Meeting invites",
            actions: {
              create: { type: ActionType.LABEL, label: "Calendar" },
            },
          },
        });
        const team = await prisma.rule.create({
          data: {
            emailAccountId: accountA,
            name: "Team",
            instructions: "Mail from the team",
            actions: { create: { type: ActionType.LABEL, label: "Team" } },
          },
        });
        for (const [ruleId, messageId] of [
          [calendar.id, "earlier-invite"],
          [team.id, "earlier-team"],
        ]) {
          await prisma.executedRule.create({
            data: {
              emailAccountId: accountA,
              threadId: "t1",
              messageId,
              ruleId,
              status: "APPLIED",
              automated: true,
            },
          });
        }

        const later = mail("later-in-thread");
        vi.mocked(mailbox.provider.getThreadMessages).mockResolvedValue([
          mail("earlier-invite", { minutesAgo: 90 }),
          mail("earlier-team", { minutesAgo: 60 }),
          later,
        ]);

        await deliver(later);

        expect(state.modelCalls).toBe(0);
        expect(analyzeSenderPattern).not.toHaveBeenCalled();
        const carried = await prisma.executedRule.findMany({
          where: { emailAccountId: accountA, messageId: "later-in-thread" },
          select: { ruleId: true, status: true },
        });
        expect(carried).toEqual(
          expect.arrayContaining([
            { ruleId: calendar.id, status: "APPLIED" },
            { ruleId: team.id, status: "APPLIED" },
          ]),
        );
      });

      test("a cold-mail candidate through the webhook asks no model", async () => {
        await prisma.rule.create({
          data: {
            emailAccountId: accountA,
            name: "Cold Email",
            systemType: SystemType.COLD_EMAIL,
            instructions: "Unsolicited sales pitches",
            actions: { create: { type: ActionType.LABEL, label: "Cold" } },
          },
        });

        await deliver(
          mail("pitch", {
            threadId: "t-pitch",
            headers: { from: "pitch@made-up-vendor.net" },
          }),
        );

        expect(state.modelCalls).toBe(0);
        expect(
          await prisma.executedRule.count({
            where: {
              emailAccountId: accountA,
              messageId: "pitch",
              rule: { systemType: SystemType.COLD_EMAIL },
            },
          }),
        ).toBe(0);
      });

      test("a cold-mail candidate checked by hand asks no model", async () => {
        await prisma.rule.create({
          data: {
            emailAccountId: accountA,
            name: "Cold Email",
            systemType: SystemType.COLD_EMAIL,
            instructions: "Unsolicited sales pitches",
            actions: { create: { type: ActionType.LABEL, label: "Cold" } },
          },
        });
        const { testColdEmailAction } = await import(
          "@/utils/actions/cold-email"
        );
        state.session = await sessionFor(accountA);

        const result = await testColdEmailAction(accountA, {
          from: "pitch@made-up-vendor.net",
          subject: "Grow your sales",
          textPlain: "We help companies like yours.",
          textHtml: null,
          snippet: "We help",
          threadId: "t-pitch",
          messageId: "pitch",
          date: Date.now() - 60_000,
        } as never);

        expect(result?.data).toMatchObject({
          isColdEmail: false,
          reason: "ai-labels-off",
        });
        expect(state.modelCalls).toBe(0);
      });

      test("sent mail without AI access asks no model and changes no state", async () => {
        state.bypassPremium = false;
        await tracker(accountA, "theirs", {
          type: "NEEDS_REPLY",
          sentAt: minutesAgo(60),
        });
        mailbox.put("t1", [TO_REPLY]);

        const loaded = await getWebhookEmailAccount({ id: accountA }, logger);
        const validated = await validateWebhookAccount(loaded, logger);

        expect(validated.success).toBe(false);
        expect(state.modelCalls).toBe(0);
        expect(mailbox.labels("t1")).toEqual([TO_REPLY]);
      });
    });

    describe("with AI labels on, nothing changes", () => {
      test("a calendar invite still starts sender analysis", async () => {
        // Only the Calendar rule, so no model is asked to pick a rule first.
        await prisma.rule.deleteMany({ where: { emailAccountId: accountA } });
        await prisma.rule.create({
          data: {
            emailAccountId: accountA,
            name: "Calendar",
            systemType: SystemType.CALENDAR,
            instructions: null,
            actions: {
              create: { type: ActionType.LABEL, label: "Calendar" },
            },
          },
        });

        await deliver(
          mail("invite", {
            threadId: "t-invite",
            attachments: [
              {
                filename: "invite.ics",
                mimeType: "text/calendar",
                size: 10,
                attachmentId: "a1",
                headers: {} as never,
              },
            ],
          }),
        );

        expect(analyzeSenderPattern).toHaveBeenCalledWith(
          expect.objectContaining({ emailAccountId: accountA }),
          expect.anything(),
        );
      });

      test("my answer goes to the model, not the no-AI clear", async () => {
        await tracker(accountA, "theirs", {
          type: "NEEDS_REPLY",
          sentAt: minutesAgo(60),
        });
        mailbox.put("t1", [TO_REPLY]);
        const answer = mail("my-answer", { outbound: true });
        vi.mocked(mailbox.provider.getThreadMessages).mockResolvedValue([
          mail("theirs", { minutesAgo: 60 }),
          answer,
        ]);

        await deliver(answer);

        expect(state.modelCalls).toBeGreaterThan(0);
        expect(mailbox.labels("t1")).toEqual([TO_REPLY]);
      });

      test("a new sender with automatic sender categories goes to the model", async () => {
        await prisma.emailAccount.update({
          where: { id: accountA },
          data: { autoCategorizeSenders: true },
        });
        await prisma.category.create({
          data: { emailAccountId: accountA, name: "Other" },
        });

        // The made-up model refuses, which the webhook passes on.
        await deliver(mail("from-new-sender", { threadId: "t-new" })).catch(
          () => {},
        );

        expect(state.modelCalls).toBeGreaterThan(0);
      });

      test("the switch action refuses another person's mailbox and a mailbox without AI access", async () => {
        const { enableAiLabelsAction } = await import("@/utils/actions/rule");

        state.session = await sessionFor(accountA);
        const crossMailbox = await enableAiLabelsAction(accountB, {
          enable: false,
        });
        expect(crossMailbox?.serverError).toBeTruthy();

        state.bypassPremium = false;
        const noAiAccess = await enableAiLabelsAction(accountA, {
          enable: false,
        });
        expect(noAiAccess?.serverError).toBeTruthy();

        const rows = await prisma.emailAccount.findMany({
          where: { id: { in: [accountA, accountB] } },
          select: { aiLabelsEnabled: true },
        });
        expect(rows.map((row) => row.aiLabelsEnabled)).toEqual([true, true]);

        state.bypassPremium = true;
        const own = await enableAiLabelsAction(accountA, { enable: false });
        expect(own?.serverError).toBeUndefined();
        const a = await prisma.emailAccount.findUniqueOrThrow({
          where: { id: accountA },
          select: { aiLabelsEnabled: true },
        });
        expect(a.aiLabelsEnabled).toBe(false);
      });
    });

    async function sessionFor(emailAccountId: string) {
      const row = await prisma.emailAccount.findUniqueOrThrow({
        where: { id: emailAccountId },
        select: { userId: true, email: true },
      });
      return { user: { id: row.userId, email: row.email } };
    }
  },
);

function minutesAgo(minutes: number) {
  return new Date(Date.now() - minutes * 60_000);
}

// Labels on threads, as the mail provider keeps them.
function createMailbox() {
  const labels = [
    { id: TO_REPLY, name: "To Reply", type: "user" },
    { id: AWAITING, name: "Awaiting Reply", type: "user" },
    { id: FOLLOW_UP, name: "Follow-up", type: "user" },
  ];
  const threads = new Map<string, Set<string>>();
  const mailbox = {
    failRemoval: false,
    // Every label a call took off, so a second removal shows.
    removed: [] as string[],
    put(threadId: string, labelIds: string[]) {
      threads.set(threadId, new Set(labelIds));
    },
    labels(threadId: string) {
      return [...(threads.get(threadId) ?? [])];
    },
    provider: createMockEmailProvider({
      isSentMessage: (message: ParsedMessage) =>
        message.labelIds?.includes("SENT") ?? false,
      isReplyInThread: (message: ParsedMessage) => message.threadId === "t1",
      getThreadMessages: vi.fn().mockResolvedValue([]),
      hasPreviousCommunicationsWithSenderOrDomain: vi
        .fn()
        .mockResolvedValue(false),
      getLabels: vi.fn(async () => labels),
      getLabelById: vi.fn(
        async (id: string) => labels.find((label) => label.id === id) ?? null,
      ),
      getLabelByName: vi.fn(
        async (name: string) =>
          labels.find((label) => label.name === name) ?? null,
      ),
      removeThreadLabels: vi.fn(async (threadId: string, ids: string[]) => {
        if (mailbox.failRemoval) throw new Error("made-up provider outage");
        for (const id of ids) {
          if (threads.get(threadId)?.delete(id)) mailbox.removed.push(id);
        }
      }),
      removeThreadLabel: vi.fn(async (threadId: string, id: string) => {
        threads.get(threadId)?.delete(id);
      }),
    }) as EmailProvider,
  };
  return mailbox;
}
