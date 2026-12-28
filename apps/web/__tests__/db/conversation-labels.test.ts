import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
  vi,
} from "vitest";
import {
  ActionType,
  ClassificationFeedbackEventType,
  ExecutedRuleStatus,
} from "@/generated/prisma/enums";
import { createTestLogger, getMockMessage } from "@/__tests__/helpers";

const RUN_DB_TESTS = process.env.RUN_DB_TESTS;

vi.mock("@/utils/webhook/google/fetch-sender-from-message", () => ({
  fetchSenderFromMessage: vi.fn().mockResolvedValue(null),
}));

// The source lookup is a set of reads over several tables, and the removal
// deletes rows by a relation, so only a real database shows what is kept.
describe.skipIf(!RUN_DB_TESTS)(
  "labels carried along a conversation (real database)",
  { timeout: 30_000 },
  () => {
    let prisma: typeof import("@/utils/prisma").default;
    let findCarriedRules: typeof import("@/utils/ai/choose-rule/conversation-labels").findCarriedRules;
    let handleLabelRemovedEvent: typeof import("@/utils/webhook/google/process-label-removed-event").handleLabelRemovedEvent;

    const logger = createTestLogger();
    const emails = ["conv-labels-a@example.com", "conv-labels-b@example.com"];
    const sender = "Ann <ann@acme.test>";
    let accountA: string;
    let accountB: string;
    let ruleA: string;
    let ruleB: string;

    const provider = {
      getThreadMessages: vi.fn(),
    } as any;

    beforeAll(async () => {
      prisma = (await import("@/utils/prisma")).default;
      ({ findCarriedRules } = await import(
        "@/utils/ai/choose-rule/conversation-labels"
      ));
      ({ handleLabelRemovedEvent } = await import(
        "@/utils/webhook/google/process-label-removed-event"
      ));
    });

    afterAll(async () => {
      await prisma?.user.deleteMany({ where: { email: { in: emails } } });
    });

    beforeEach(async () => {
      await prisma.user.deleteMany({ where: { email: { in: emails } } });
      [accountA, accountB] = await Promise.all(emails.map(createAccount));
      ruleA = await createRule(accountA);
      ruleB = await createRule(accountB);
      provider.getThreadMessages.mockResolvedValue([
        getMockMessage({ id: "m1", threadId: "t1", from: sender }),
        getMockMessage({ id: "m2", threadId: "t1", from: sender }),
      ]);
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

    async function createRule(emailAccountId: string) {
      const rule = await prisma.rule.create({
        data: {
          name: "Newsletter",
          emailAccountId,
          actions: {
            create: {
              type: ActionType.LABEL,
              label: "News",
              labelId: "label-1",
            },
          },
        },
      });
      return rule.id;
    }

    function executed(
      emailAccountId: string,
      ruleId: string,
      messageId: string,
      matchMetadata?: object,
      status: ExecutedRuleStatus = ExecutedRuleStatus.APPLIED,
    ) {
      return prisma.executedRule.create({
        data: {
          emailAccountId,
          ruleId,
          threadId: "t1",
          messageId,
          status,
          automated: true,
          matchMetadata,
        },
      });
    }

    function feedback(
      emailAccountId: string,
      ruleId: string,
      messageId: string,
      eventType: ClassificationFeedbackEventType,
    ) {
      return prisma.classificationFeedback.create({
        data: {
          emailAccountId,
          ruleId,
          threadId: "t1",
          messageId,
          eventType,
          sender: "ann@acme.test",
        },
      });
    }

    async function carriedIds(emailAccountId: string) {
      const rules = await prisma.rule.findMany({
        where: { emailAccountId },
        include: { actions: true },
      });
      const { carried } = await findCarriedRules({
        rules,
        message: getMockMessage({
          id: "m2",
          threadId: "t1",
          from: sender,
        }),
        emailAccountId,
        provider,
        logger,
      });
      return carried.map((rule) => rule.id);
    }

    test("a run of the rule on an earlier mail is a source, also with NULL metadata", async () => {
      await executed(accountA, ruleA, "m1");
      expect(await carriedIds(accountA)).toEqual([ruleA]);
    });

    test("another mailbox's row with the same ids gives no carry", async () => {
      await executed(accountB, ruleB, "m1");
      expect(await carriedIds(accountA)).toEqual([]);
    });

    test("a copy is no source, and neither is a label-added row beside a run", async () => {
      await executed(accountA, ruleA, "m1", [{ type: "CONVERSATION" }]);
      await feedback(
        accountA,
        ruleA,
        "m1",
        ClassificationFeedbackEventType.LABEL_ADDED,
      );
      expect(await carriedIds(accountA)).toEqual([]);
    });

    test("the user's own label is a source, until the label is taken off", async () => {
      await feedback(
        accountA,
        ruleA,
        "m1",
        ClassificationFeedbackEventType.LABEL_ADDED,
      );
      await feedback(
        accountB,
        ruleB,
        "m1",
        ClassificationFeedbackEventType.LABEL_ADDED,
      );
      expect(await carriedIds(accountA)).toEqual([ruleA]);

      await feedback(
        accountA,
        ruleA,
        "m3",
        ClassificationFeedbackEventType.LABEL_ADDED,
      );

      await handleLabelRemovedEvent(
        { message: { id: "m1", threadId: "t1" }, labelIds: ["label-1"] },
        { emailAccount: { id: accountA } as any, provider },
        logger,
      );

      expect(await carriedIds(accountA)).toEqual([]);
      const left = await prisma.classificationFeedback.findMany({
        select: { emailAccountId: true, messageId: true, eventType: true },
        where: { emailAccountId: { in: [accountA, accountB] } },
      });
      // no removal feedback is written; other mails and mailboxes keep theirs
      expect(left.filter((row) => row.eventType === "LABEL_REMOVED")).toEqual(
        [],
      );
      expect(left).toHaveLength(2);
      expect(
        left.map((row) => `${row.emailAccountId}:${row.messageId}`).sort(),
      ).toEqual([`${accountA}:m3`, `${accountB}:m1`].sort());
    });

    test("a label removed in the conversation refuses the carry", async () => {
      await executed(accountA, ruleA, "m1");
      await feedback(
        accountA,
        ruleA,
        "m1",
        ClassificationFeedbackEventType.LABEL_REMOVED,
      );
      expect(await carriedIds(accountA)).toEqual([]);
    });
  },
);
