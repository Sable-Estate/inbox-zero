import { NextRequest } from "next/server";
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
  ExecutedRuleStatus,
  ScheduledActionStatus,
} from "@/generated/prisma/enums";

const sends = vi.hoisted(() => ({ count: 0 }));

vi.mock("server-only", () => ({}));
vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  after: vi.fn(),
}));
vi.mock("@/env", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/env")>();
  const settings: Record<string, unknown> = {
    CRON_SECRET: "made-up-cron-secret",
    INTERNAL_API_KEY: "made-up-internal-key",
    QSTASH_TOKEN: undefined,
  };
  const env = new Proxy(original.env, {
    get: (target, key) =>
      String(key) in settings
        ? settings[String(key)]
        : Reflect.get(target, key),
  });
  return { ...original, env };
});
vi.mock("@/utils/middleware", async () => {
  const { createWithErrorTestMiddleware } = await import("@/__tests__/helpers");
  return createWithErrorTestMiddleware();
});
vi.mock("@/utils/rule/rule-history", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/utils/rule/rule-history")>()),
  createRuleHistory: vi.fn(),
}));
vi.mock("@/utils/snooze/process-due", () => ({
  processDueSnoozedThreads: vi.fn(async () => ({})),
}));
vi.mock("@/utils/scheduled-email/service", () => ({
  processDueScheduledEmails: vi.fn(async () => ({})),
}));
vi.mock("@/utils/email/provider", () => ({
  createEmailProvider: vi.fn(async () => ({
    getMessage: vi.fn(async (id: string) => ({
      id,
      threadId: "thread-1",
      externalUrl: "",
      headers: {
        from: "sender@example.com",
        to: "person@example.com",
        subject: "Made-up subject",
        date: "2026-01-01T00:00:00Z",
      },
      textPlain: "Made-up body",
      textHtml: "",
      snippet: "",
      attachments: [],
      internalDate: "1767225600000",
    })),
  })),
}));
// Every delayed action that reaches the mailbox goes through here.
vi.mock("@/utils/ai/actions", () => ({
  runActionFunction: vi.fn(async () => {
    sends.count += 1;
    return {};
  }),
}));

const RUN_DB_TESTS = process.env.RUN_DB_TESTS;
const ACCOUNT_EMAIL = "waiting-actions-test@example.com";
const ORGANIZATION_SLUG = "waiting-actions-test-org";

const SWITCHED_OFF =
  "Delayed action cancelled because its rule was switched off";
const DELETED = "Delayed action cancelled because its rule was deleted";
const ACTION_REMOVED =
  "Delayed action cancelled because the action was removed from its rule";

const PERSONAL_TYPES = [
  ActionType.REPLY,
  ActionType.SEND_EMAIL,
  ActionType.FORWARD,
  ActionType.LABEL,
] as const;
const ENTRIES = ["queue", "cron"] as const;
type Entry = (typeof ENTRIES)[number];

describe.skipIf(!RUN_DB_TESTS)(
  "waiting actions of a rule that is no longer active (real database)",
  { timeout: 60_000 },
  () => {
    let prisma: typeof import("@/utils/prisma").default;
    let rules: typeof import("@/utils/rule/rule");
    let organizationRules: typeof import("@/utils/organizations/rules");
    let executeRoute: typeof import("@/app/api/scheduled-actions/execute/route");
    let cronRoute: typeof import("@/app/api/cron/scheduled-actions/route");
    let logger: import("@/utils/logger").Logger;
    let emailAccountId: string;

    beforeAll(async () => {
      prisma = (await import("@/utils/prisma")).default;
      rules = await import("@/utils/rule/rule");
      organizationRules = await import("@/utils/organizations/rules");
      executeRoute = await import("@/app/api/scheduled-actions/execute/route");
      cronRoute = await import("@/app/api/cron/scheduled-actions/route");
      logger = (await import("@/utils/logger")).createScopedLogger(
        "waiting-actions-test",
      );
    });

    beforeEach(async () => {
      sends.count = 0;
      await cleanUp();
      emailAccountId = await seedAccount();
    });

    afterAll(async () => {
      await cleanUp();
      await prisma.$disconnect();
    });

    describe.each(PERSONAL_TYPES)("a delayed %s of a personal rule", (type) => {
      describe.each(ENTRIES)("through the %s entry", (entry) => {
        test("does not run once the rule is switched off at run time", async () => {
          const { ruleId, scheduledActionId } = await seedWaitingAction(type);
          // Written straight to the row, as a switch-off a moment before the send.
          await prisma.rule.update({
            where: { id: ruleId },
            data: { enabled: false },
          });

          await runEntry(entry, scheduledActionId);

          await expectCancelled(scheduledActionId, SWITCHED_OFF);
        });

        test("does not run once the rule is deleted at run time", async () => {
          const { ruleId, scheduledActionId } = await seedWaitingAction(type);
          await prisma.rule.delete({ where: { id: ruleId } });

          await runEntry(entry, scheduledActionId);

          await expectCancelled(scheduledActionId, DELETED);
        });

        test("is cancelled when the rule is switched off, and stays cancelled when it is switched on again", async () => {
          const { ruleId, scheduledActionId } = await seedWaitingAction(type);

          await rules.setRuleEnabled({
            ruleId,
            emailAccountId,
            enabled: false,
          });
          await expectCancelled(scheduledActionId, SWITCHED_OFF);

          await rules.setRuleEnabled({ ruleId, emailAccountId, enabled: true });
          await runEntry(entry, scheduledActionId);

          await expectCancelled(scheduledActionId, SWITCHED_OFF);
        });

        test("is cancelled when the rule is deleted", async () => {
          const { ruleId, scheduledActionId } = await seedWaitingAction(type);

          await rules.deleteRule({ emailAccountId, ruleId });
          await expectCancelled(scheduledActionId, DELETED);

          await runEntry(entry, scheduledActionId);
          await expectCancelled(scheduledActionId, DELETED);
        });

        test("is cancelled when the action is taken off the rule", async () => {
          const { ruleId, scheduledActionId } = await seedWaitingAction(type);

          await rules.replaceRuleWithResolvedActions({
            ruleId,
            emailAccountId,
            data: {},
            actions: [{ type: ActionType.ARCHIVE }],
          });
          await expectCancelled(scheduledActionId, ACTION_REMOVED);

          await runEntry(entry, scheduledActionId);
          await expectCancelled(scheduledActionId, ACTION_REMOVED);
        });

        test("still runs when the rule's text and condition are only edited", async () => {
          const { ruleId, scheduledActionId } = await seedWaitingAction(type);

          await rules.partialUpdateRule({
            ruleId,
            emailAccountId,
            data: { instructions: "Made-up changed instructions" },
          });
          await runEntry(entry, scheduledActionId);

          expect(sends.count).toBe(1);
          const action = await prisma.scheduledAction.findUniqueOrThrow({
            where: { id: scheduledActionId },
          });
          expect(action.status).toBe(ScheduledActionStatus.COMPLETED);
        });

        test("does not move to a new rule created under the same name", async () => {
          const { ruleId, scheduledActionId } = await seedWaitingAction(type);

          await rules.deleteRule({ emailAccountId, ruleId });
          const replacement = await rules.createRuleWithResolvedActions({
            emailAccountId,
            data: { name: "Made-up rule" },
            actions: [actionFor(type)],
            skipSenderOnlyOverlapCheck: true,
          });
          await runEntry(entry, scheduledActionId);

          await expectCancelled(scheduledActionId, DELETED);
          const executedRule = await prisma.executedRule.findFirstOrThrow({
            where: { scheduledActions: { some: { id: scheduledActionId } } },
          });
          expect(executedRule.ruleId).toBeNull();
          expect(executedRule.ruleId).not.toBe(replacement.id);
        });
      });
    });

    describe.each(
      ENTRIES,
    )("a delayed label of a team rule through the %s entry", (entry) => {
      test("is cancelled when the team switches the rule off", async () => {
        const { organizationId, organizationRuleId } = await seedTeamRule();
        const { scheduledActionId } =
          await seedTeamWaitingAction(organizationRuleId);

        await organizationRules.setOrganizationRuleEnabled({
          organizationRuleId,
          organizationId,
          enabled: false,
        });
        await expectCancelled(scheduledActionId, SWITCHED_OFF);

        await runEntry(entry, scheduledActionId);
        await expectCancelled(scheduledActionId, SWITCHED_OFF);
      });

      test("is cancelled when the member switches their copy off", async () => {
        const { organizationRuleId } = await seedTeamRule();
        const { ruleId, scheduledActionId } =
          await seedTeamWaitingAction(organizationRuleId);

        await organizationRules.setMemberOrganizationRuleEnabled({
          ruleId,
          emailAccountId,
          enabled: false,
        });
        await expectCancelled(scheduledActionId, SWITCHED_OFF);

        await runEntry(entry, scheduledActionId);
        await expectCancelled(scheduledActionId, SWITCHED_OFF);
      });

      test("is cancelled when the team deletes the rule", async () => {
        const { organizationId, organizationRuleId } = await seedTeamRule();
        const { scheduledActionId } =
          await seedTeamWaitingAction(organizationRuleId);

        await organizationRules.deleteOrganizationRuleAndMemberCopies({
          organizationRuleId,
          organizationId,
        });
        await expectCancelled(scheduledActionId, DELETED);

        await runEntry(entry, scheduledActionId);
        await expectCancelled(scheduledActionId, DELETED);
      });

      test("is cancelled when the member leaves the team", async () => {
        const { organizationId, organizationRuleId } = await seedTeamRule();
        const { scheduledActionId } =
          await seedTeamWaitingAction(organizationRuleId);

        await organizationRules.deleteMemberOrganizationRuleCopies({
          emailAccountId,
          organizationId,
        });
        await expectCancelled(scheduledActionId, DELETED);

        await runEntry(entry, scheduledActionId);
        await expectCancelled(scheduledActionId, DELETED);
      });

      test("does not run once the copy is switched off at run time", async () => {
        const { organizationRuleId } = await seedTeamRule();
        const { ruleId, scheduledActionId } =
          await seedTeamWaitingAction(organizationRuleId);
        await prisma.rule.update({
          where: { id: ruleId },
          data: { enabled: false },
        });

        await runEntry(entry, scheduledActionId);

        await expectCancelled(scheduledActionId, SWITCHED_OFF);
      });

      test("keeps waiting when the team sync rewrites the copy in place", async () => {
        const { organizationRuleId } = await seedTeamRule();
        const { ruleId, scheduledActionId } =
          await seedTeamWaitingAction(organizationRuleId);

        await organizationRules.syncOrganizationRuleToMembers({
          organizationRuleId,
          logger,
        });
        const copy = await prisma.rule.findFirstOrThrow({
          where: { organizationRuleId, emailAccountId },
        });
        expect(copy.id).toBe(ruleId);

        await runEntry(entry, scheduledActionId);

        expect(sends.count).toBe(1);
        const action = await prisma.scheduledAction.findUniqueOrThrow({
          where: { id: scheduledActionId },
        });
        expect(action.status).toBe(ScheduledActionStatus.COMPLETED);
      });
    });

    test("a waiting action of an active rule still runs through both entries", async () => {
      const first = await seedWaitingAction(ActionType.REPLY, "Rule one");
      const second = await seedWaitingAction(ActionType.REPLY, "Rule two");

      await runEntry("queue", first.scheduledActionId);
      await runEntry("cron", second.scheduledActionId);

      expect(sends.count).toBe(2);
    });

    async function expectCancelled(scheduledActionId: string, reason: string) {
      expect(sends.count).toBe(0);
      const action = await prisma.scheduledAction.findUniqueOrThrow({
        where: { id: scheduledActionId },
        include: { executedRule: true },
      });
      expect(action.status).toBe(ScheduledActionStatus.CANCELLED);
      expect(action.executedActionId).toBeNull();
      expect(action.executedRule.status).toBe(ExecutedRuleStatus.SKIPPED);
      expect(action.executedRule.reason).toBe(reason);
    }

    async function runEntry(entry: Entry, scheduledActionId: string) {
      if (entry === "queue") {
        const response = await executeRoute.POST(
          new NextRequest("http://localhost/api/scheduled-actions/execute", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-api-key": "made-up-internal-key",
            },
            body: JSON.stringify({ scheduledActionId }),
          }),
          {} as never,
        );
        expect(response.status).toBe(200);
        return;
      }
      const response = await cronRoute.GET(
        new NextRequest("http://localhost/api/cron/scheduled-actions", {
          headers: { authorization: "Bearer made-up-cron-secret" },
        }),
        {} as never,
      );
      expect(response.status).toBe(200);
    }

    async function seedWaitingAction(type: ActionType, name = "Made-up rule") {
      const rule = await prisma.rule.create({
        data: {
          emailAccountId,
          name,
          instructions: "Made-up instructions",
          actions: {
            create: [{ ...actionFor(type), delayInMinutes: 60 }],
          },
        },
      });
      const scheduledActionId = await seedScheduledAction({
        ruleId: rule.id,
        type,
        fromOrganizationRule: false,
      });
      return { ruleId: rule.id, scheduledActionId };
    }

    async function seedTeamRule() {
      const organization = await prisma.organization.create({
        data: { name: "Made-up team", slug: ORGANIZATION_SLUG },
      });
      await prisma.member.create({
        data: { organizationId: organization.id, emailAccountId },
      });
      const organizationRule = await organizationRules.createOrganizationRule({
        organizationId: organization.id,
        data: { name: "Made-up team rule", instructions: "Made-up" },
        actions: [
          { type: ActionType.LABEL, label: "Team", delayInMinutes: 60 },
        ],
        logger,
      });
      return {
        organizationId: organization.id,
        organizationRuleId: organizationRule.id,
      };
    }

    async function seedTeamWaitingAction(organizationRuleId: string) {
      const copy = await prisma.rule.findFirstOrThrow({
        where: { organizationRuleId, emailAccountId },
      });
      const scheduledActionId = await seedScheduledAction({
        ruleId: copy.id,
        type: ActionType.LABEL,
        fromOrganizationRule: true,
      });
      return { ruleId: copy.id, scheduledActionId };
    }

    async function seedScheduledAction({
      ruleId,
      type,
      fromOrganizationRule,
    }: {
      ruleId: string;
      type: ActionType;
      fromOrganizationRule: boolean;
    }) {
      const { type: _type, ...fields } = actionFor(type);
      const messageId = `message-${crypto.randomUUID()}`;
      const executedRule = await prisma.executedRule.create({
        data: {
          emailAccountId,
          ruleId,
          fromOrganizationRule,
          messageId,
          threadId: "thread-1",
          status: ExecutedRuleStatus.APPLYING,
          automated: true,
        },
      });
      const scheduledAction = await prisma.scheduledAction.create({
        data: {
          executedRuleId: executedRule.id,
          emailAccountId,
          messageId,
          threadId: "thread-1",
          actionType: type,
          scheduledFor: new Date(Date.now() - 60_000),
          ...fields,
        },
      });
      return scheduledAction.id;
    }

    async function seedAccount() {
      const user = await prisma.user.create({ data: { email: ACCOUNT_EMAIL } });
      const account = await prisma.account.create({
        data: {
          userId: user.id,
          provider: "google",
          providerAccountId: "provider-waiting-actions-test",
          type: "oauth",
        },
      });
      const emailAccount = await prisma.emailAccount.create({
        data: { accountId: account.id, email: ACCOUNT_EMAIL, userId: user.id },
      });
      return emailAccount.id;
    }

    async function cleanUp() {
      await prisma.organization.deleteMany({
        where: { slug: ORGANIZATION_SLUG },
      });
      await prisma.user.deleteMany({ where: { email: ACCOUNT_EMAIL } });
    }
  },
);

function actionFor(type: ActionType) {
  switch (type) {
    case ActionType.REPLY:
      return { type, content: "Made-up reply" };
    case ActionType.SEND_EMAIL:
      return {
        type,
        to: "someone@example.com",
        subject: "Made-up",
        content: "Made-up message",
      };
    case ActionType.FORWARD:
      return { type, to: "someone@example.com" };
    case ActionType.LABEL:
      return { type, label: "Made-up label" };
    default:
      return { type };
  }
}
