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
import { ORGANIZATION_RULE_BLOCKED_ACTION_MESSAGE } from "@/utils/organizations/rule-action-types";

const sends = vi.hoisted(() => ({ count: 0 }));
// A made-up mailbox: label and folder names to ids, and ids that are stale.
const mailbox = vi.hoisted(() => ({
  labels: new Map<string, string>(),
  folders: new Map<string, string>(),
  staleLabelIds: new Map<string, string>(),
}));
const afterCallbacks = vi.hoisted(() => [] as (() => unknown)[]);
const session = vi.hoisted(() => ({
  current: null as { user: { id: string; email: string } } | null,
}));

vi.mock("server-only", () => ({}));
vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  after: vi.fn((callback: () => unknown) => {
    afterCallbacks.push(callback);
  }),
}));
vi.mock("@/env", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/env")>();
  const settings: Record<string, unknown> = {
    CRON_SECRET: "made-up-cron-secret",
    INTERNAL_API_KEY: "made-up-internal-key",
    QSTASH_TOKEN: undefined,
    ADMINS: ["waiting-actions-test@example.com"],
  };
  const env = new Proxy(original.env, {
    get: (target, key) =>
      String(key) in settings
        ? settings[String(key)]
        : Reflect.get(target, key),
  });
  return { ...original, env };
});
vi.mock("@/utils/auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/utils/auth")>()),
  auth: async () => session.current,
}));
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
    getLabelByName: vi.fn(async (name: string) => {
      const id = mailbox.labels.get(name);
      return id ? { id, name } : null;
    }),
    createLabel: vi.fn(async (name: string) => {
      const id = `label-${name}`;
      mailbox.labels.set(name, id);
      return { id, name };
    }),
    labelMessage: vi.fn(async ({ labelId }: { labelId: string }) => {
      const actualLabelId = mailbox.staleLabelIds.get(labelId);
      return actualLabelId
        ? { usedFallback: true, actualLabelId }
        : { usedFallback: false, actualLabelId: labelId };
    }),
    getOrCreateFolderIdByName: vi.fn(async (name: string) => {
      const id = mailbox.folders.get(name) ?? `folder-${name}`;
      mailbox.folders.set(name, id);
      return id;
    }),
    moveThreadToFolder: vi.fn(async () => undefined),
  })),
}));
// Every delayed action that reaches the mailbox goes through here. Labels and
// folders run the real code, which fills in and refreshes the rule's ids.
vi.mock("@/utils/ai/actions", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/utils/ai/actions")>();
  return {
    runActionFunction: vi.fn(
      async (options: Parameters<typeof original.runActionFunction>[0]) => {
        sends.count += 1;
        if (
          options.action.type === "LABEL" ||
          options.action.type === "MOVE_FOLDER"
        ) {
          return original.runActionFunction(options);
        }
        return {};
      },
    ),
  };
});

const RUN_DB_TESTS = process.env.RUN_DB_TESTS;
const ACCOUNT_EMAIL = "waiting-actions-test@example.com";
const OTHER_ACCOUNT_EMAIL = "waiting-actions-test-other@example.com";
const ORGANIZATION_SLUG = "waiting-actions-test-org";

const SWITCHED_OFF =
  "Delayed action cancelled because its rule was switched off";
const DELETED = "Delayed action cancelled because its rule was deleted";
const ACTION_REMOVED =
  "Delayed action cancelled because the action was removed from its rule";
const ACTION_CHANGED =
  "Delayed action cancelled because the action was changed";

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
    let ruleActions: typeof import("@/utils/actions/rule");
    let adminActions: typeof import("@/utils/actions/admin");
    let logger: import("@/utils/logger").Logger;
    let emailAccountId: string;

    beforeAll(async () => {
      prisma = (await import("@/utils/prisma")).default;
      rules = await import("@/utils/rule/rule");
      organizationRules = await import("@/utils/organizations/rules");
      executeRoute = await import("@/app/api/scheduled-actions/execute/route");
      cronRoute = await import("@/app/api/cron/scheduled-actions/route");
      ruleActions = await import("@/utils/actions/rule");
      adminActions = await import("@/utils/actions/admin");
      logger = (await import("@/utils/logger")).createScopedLogger(
        "waiting-actions-test",
      );
    });

    beforeEach(async () => {
      sends.count = 0;
      mailbox.labels.clear();
      mailbox.folders.clear();
      mailbox.staleLabelIds.clear();
      afterCallbacks.length = 0;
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

    describe.each(ENTRIES)("an edited action through the %s entry", (entry) => {
      test("of two labels, the removed one is cancelled and the kept one runs", async () => {
        const rule = await prisma.rule.create({
          data: {
            emailAccountId,
            name: "Made-up rule",
            instructions: "Made-up instructions",
            actions: {
              create: [
                {
                  type: ActionType.LABEL,
                  label: "Label A",
                  delayInMinutes: 60,
                },
                {
                  type: ActionType.LABEL,
                  label: "Label B",
                  delayInMinutes: 60,
                },
              ],
            },
          },
        });
        const removed = await seedScheduledAction({
          ruleId: rule.id,
          type: ActionType.LABEL,
          fromOrganizationRule: false,
          fields: { label: "Label A" },
        });
        const kept = await seedScheduledAction({
          ruleId: rule.id,
          type: ActionType.LABEL,
          fromOrganizationRule: false,
          fields: { label: "Label B" },
        });

        await rules.replaceRuleWithResolvedActions({
          ruleId: rule.id,
          emailAccountId,
          data: {},
          actions: [
            { type: ActionType.LABEL, label: "Label B", delayInMinutes: 60 },
          ],
        });
        await runEntry(entry, removed);
        await runEntry(entry, kept);

        expect(sends.count).toBe(1);
        const [removedAction, keptAction] = await Promise.all(
          [removed, kept].map((id) =>
            prisma.scheduledAction.findUniqueOrThrow({ where: { id } }),
          ),
        );
        expect(removedAction.status).toBe(ScheduledActionStatus.CANCELLED);
        expect(removedAction.executedActionId).toBeNull();
        expect(keptAction.status).toBe(ScheduledActionStatus.COMPLETED);
      });

      test("a label replaced by another label is cancelled as changed", async () => {
        const { ruleId, scheduledActionId } = await seedWaitingAction(
          ActionType.LABEL,
        );

        await rules.replaceRuleWithResolvedActions({
          ruleId,
          emailAccountId,
          data: {},
          actions: [
            {
              type: ActionType.LABEL,
              label: "Other label",
              delayInMinutes: 60,
            },
          ],
        });
        await expectCancelled(scheduledActionId, ACTION_CHANGED);

        await runEntry(entry, scheduledActionId);
        await expectCancelled(scheduledActionId, ACTION_CHANGED);
      });

      test("a reply whose text changed is cancelled as changed", async () => {
        const { ruleId, scheduledActionId } = await seedWaitingAction(
          ActionType.REPLY,
        );

        await rules.updateRuleActions({
          ruleId,
          emailAccountId,
          actions: [
            {
              type: ActionType.REPLY,
              fields: { content: "Made-up changed reply" },
              delayInMinutes: 60,
            },
          ],
          provider: "google",
          logger,
        });
        await expectCancelled(scheduledActionId, ACTION_CHANGED);

        await runEntry(entry, scheduledActionId);
        await expectCancelled(scheduledActionId, ACTION_CHANGED);
      });

      test("a reply changed while waiting, written straight to the row, does not run", async () => {
        const { ruleId, scheduledActionId } = await seedWaitingAction(
          ActionType.REPLY,
        );
        await prisma.action.updateMany({
          where: { ruleId },
          data: { content: "Made-up changed reply" },
        });

        await runEntry(entry, scheduledActionId);

        await expectCancelled(scheduledActionId, ACTION_CHANGED);
      });

      test("the same action saved again unchanged keeps waiting and runs", async () => {
        const { ruleId, scheduledActionId } = await seedWaitingAction(
          ActionType.SEND_EMAIL,
        );

        await rules.replaceRuleWithResolvedActions({
          ruleId,
          emailAccountId,
          data: {},
          actions: [
            { ...actionFor(ActionType.SEND_EMAIL), delayInMinutes: 60 },
          ],
        });
        const waiting = await prisma.scheduledAction.findUniqueOrThrow({
          where: { id: scheduledActionId },
        });
        expect(waiting.status).toBe(ScheduledActionStatus.PENDING);

        await runEntry(entry, scheduledActionId);

        expect(sends.count).toBe(1);
        const action = await prisma.scheduledAction.findUniqueOrThrow({
          where: { id: scheduledActionId },
        });
        expect(action.status).toBe(ScheduledActionStatus.COMPLETED);
      });

      test("a reply written from a template keeps waiting while the template is unchanged", async () => {
        const template =
          "Hello {{write the name}},\n\n{{write a reply}}\n\n100% sure_";
        const rule = await prisma.rule.create({
          data: {
            emailAccountId,
            name: "Made-up rule",
            instructions: "Made-up instructions",
            actions: {
              create: [
                {
                  type: ActionType.REPLY,
                  content: template,
                  delayInMinutes: 60,
                },
              ],
            },
          },
        });
        const scheduledActionId = await seedScheduledAction({
          ruleId: rule.id,
          type: ActionType.REPLY,
          fromOrganizationRule: false,
          fields: { content: "Hello Sam,\n\nMade-up\nanswer\n\n100% sure_" },
        });

        await rules.replaceRuleWithResolvedActions({
          ruleId: rule.id,
          emailAccountId,
          data: {},
          actions: [
            { type: ActionType.REPLY, content: template, delayInMinutes: 60 },
          ],
        });
        await runEntry(entry, scheduledActionId);

        expect(sends.count).toBe(1);
      });

      test("a reply whose template text changed is cancelled as changed", async () => {
        const rule = await prisma.rule.create({
          data: {
            emailAccountId,
            name: "Made-up rule",
            instructions: "Made-up instructions",
            actions: {
              create: [
                {
                  type: ActionType.REPLY,
                  content: "Hello {{write the name}}",
                  delayInMinutes: 60,
                },
              ],
            },
          },
        });
        const scheduledActionId = await seedScheduledAction({
          ruleId: rule.id,
          type: ActionType.REPLY,
          fromOrganizationRule: false,
          fields: { content: "Hello Sam" },
        });
        await prisma.action.updateMany({
          where: { ruleId: rule.id },
          data: { content: "Goodbye {{write the name}}" },
        });

        await runEntry(entry, scheduledActionId);

        await expectCancelled(scheduledActionId, ACTION_CHANGED);
      });
    });

    test("a run whose other actions already ran keeps its history and adds the reason", async () => {
      const { ruleId, scheduledActionId } = await seedWaitingAction(
        ActionType.REPLY,
      );
      const { executedRuleId } = await prisma.scheduledAction.findUniqueOrThrow(
        {
          where: { id: scheduledActionId },
        },
      );
      await prisma.executedRule.update({
        where: { id: executedRuleId },
        data: {
          reason: "Made-up match reason",
          actionItems: { create: { type: ActionType.ARCHIVE } },
        },
      });

      await rules.setRuleEnabled({ ruleId, emailAccountId, enabled: false });

      const executedRule = await prisma.executedRule.findUniqueOrThrow({
        where: { id: executedRuleId },
      });
      expect(executedRule.status).toBe(ExecutedRuleStatus.APPLIED);
      expect(executedRule.reason).toBe(`Made-up match reason\n${SWITCHED_OFF}`);
    });

    describe("writes that stop halfway", () => {
      test("a failing follow-up write leaves no cancelled action without its reason", async () => {
        const { ruleId, scheduledActionId } = await seedWaitingAction(
          ActionType.REPLY,
        );
        const update = vi
          .spyOn(prisma.executedRule, "update")
          .mockRejectedValue(new Error("Made-up stop"));

        try {
          await rules
            .setRuleEnabled({ ruleId, emailAccountId, enabled: false })
            .catch(() => undefined);
        } finally {
          update.mockRestore();
        }

        await expectAllOrNothing(scheduledActionId, SWITCHED_OFF);
      });

      test("a failing follow-up write at run time leaves no cancelled action without its reason", async () => {
        const { ruleId, scheduledActionId } = await seedWaitingAction(
          ActionType.REPLY,
        );
        await prisma.rule.update({
          where: { id: ruleId },
          data: { enabled: false },
        });
        const update = vi
          .spyOn(prisma.executedRule, "update")
          .mockRejectedValue(new Error("Made-up stop"));

        try {
          await runEntry("queue", scheduledActionId);
        } finally {
          update.mockRestore();
        }

        await expectAllOrNothing(scheduledActionId, SWITCHED_OFF);
      });

      test("a failing rule write cancels nothing", async () => {
        const { ruleId, scheduledActionId } = await seedWaitingAction(
          ActionType.REPLY,
        );

        await expect(
          rules.replaceRuleWithResolvedActions({
            ruleId,
            emailAccountId,
            data: {},
            actions: [{ type: ActionType.ARCHIVE }],
            expectedUpdatedAt: new Date(0),
          }),
        ).rejects.toThrow();

        const action = await prisma.scheduledAction.findUniqueOrThrow({
          where: { id: scheduledActionId },
          include: { executedRule: true },
        });
        expect(action.status).toBe(ScheduledActionStatus.PENDING);
        expect(action.executedRule.status).toBe(ExecutedRuleStatus.APPLYING);
        expect(action.executedRule.reason).toBeNull();
      });
    });

    describe("switching off or resetting many rules at once", () => {
      test("toggling all rules off cancels their waiting actions", async () => {
        const first = await seedWaitingAction(ActionType.REPLY, "Rule one");
        const second = await seedWaitingAction(ActionType.LABEL, "Rule two");

        const result = await ruleActions.toggleAllRulesAction(emailAccountId, {
          enabled: false,
        });
        expect(result?.serverError).toBeUndefined();

        for (const { scheduledActionId } of [first, second]) {
          await expectCancelled(scheduledActionId, SWITCHED_OFF);
          await runEntry("cron", scheduledActionId);
          await expectCancelled(scheduledActionId, SWITCHED_OFF);
        }
      });

      test("an admin disabling all rules cancels their waiting actions", async () => {
        const first = await seedWaitingAction(ActionType.FORWARD, "Rule one");
        const second = await seedWaitingAction(
          ActionType.SEND_EMAIL,
          "Rule two",
        );

        const result = await adminActions.adminDisableAllRulesAction({
          email: ACCOUNT_EMAIL,
        });
        expect(result?.serverError).toBeUndefined();

        for (const { scheduledActionId } of [first, second]) {
          await expectCancelled(scheduledActionId, SWITCHED_OFF);
          await runEntry("queue", scheduledActionId);
          await expectCancelled(scheduledActionId, SWITCHED_OFF);
        }
      });

      test("an onboarding reset that deletes a system rule cancels its waiting action", async () => {
        const rule = await prisma.rule.create({
          data: {
            emailAccountId,
            name: "Made-up newsletters",
            instructions: "Made-up instructions",
            systemType: "NEWSLETTER",
            actions: {
              create: [{ ...actionFor(ActionType.LABEL), delayInMinutes: 60 }],
            },
          },
        });
        const scheduledActionId = await seedScheduledAction({
          ruleId: rule.id,
          type: ActionType.LABEL,
          fromOrganizationRule: false,
        });

        const result = await ruleActions.createRulesOnboardingAction(
          emailAccountId,
          [],
        );
        expect(result?.serverError).toBeUndefined();
        expect(await prisma.rule.count({ where: { id: rule.id } })).toBe(0);

        await expectCancelled(scheduledActionId, DELETED);
        await runEntry("cron", scheduledActionId);
        await expectCancelled(scheduledActionId, DELETED);
      });
    });

    test("a waiting action of an active rule still runs through both entries", async () => {
      const first = await seedWaitingAction(ActionType.REPLY, "Rule one");
      const second = await seedWaitingAction(ActionType.REPLY, "Rule two");

      await runEntry("queue", first.scheduledActionId);
      await runEntry("cron", second.scheduledActionId);

      expect(sends.count).toBe(2);
    });

    describe("label and folder ids the app fills in by itself", () => {
      test("a label id filled in by the first run does not cancel the second waiting action", async () => {
        const ruleId = await seedRuleWithAction({
          type: ActionType.LABEL,
          label: "Receipts",
        });
        const first = await seedScheduledAction({
          ruleId,
          type: ActionType.LABEL,
          fromOrganizationRule: false,
          fields: { label: "Receipts" },
        });
        const second = await seedScheduledAction({
          ruleId,
          type: ActionType.LABEL,
          fromOrganizationRule: false,
          fields: { label: "Receipts" },
        });

        await runEntry("queue", first);
        await runAfterCallbacks();
        const action = await prisma.action.findFirstOrThrow({
          where: { ruleId },
        });
        expect(action.labelId).toBe("label-Receipts");
        await runEntry("queue", second);

        await expectRan([first, second]);
      });

      test("a folder id filled in by the first run does not cancel the second waiting action", async () => {
        const ruleId = await seedRuleWithAction({
          type: ActionType.MOVE_FOLDER,
          folderName: "Made-up folder",
        });
        const first = await seedScheduledAction({
          ruleId,
          type: ActionType.MOVE_FOLDER,
          fromOrganizationRule: false,
          fields: { folderName: "Made-up folder" },
        });
        const second = await seedScheduledAction({
          ruleId,
          type: ActionType.MOVE_FOLDER,
          fromOrganizationRule: false,
          fields: { folderName: "Made-up folder" },
        });

        await runEntry("queue", first);
        await runAfterCallbacks();
        const action = await prisma.action.findFirstOrThrow({
          where: { ruleId },
        });
        expect(action.folderId).toBe("folder-Made-up folder");
        await runEntry("queue", second);

        await expectRan([first, second]);
      });

      test("a stale label id refreshed by the first run does not cancel the second waiting action", async () => {
        mailbox.staleLabelIds.set("label-stale", "label-fresh");
        const ruleId = await seedRuleWithAction({
          type: ActionType.LABEL,
          label: "Receipts",
          labelId: "label-stale",
        });
        const fields = { label: "Receipts", labelId: "label-stale" };
        const first = await seedScheduledAction({
          ruleId,
          type: ActionType.LABEL,
          fromOrganizationRule: false,
          fields,
        });
        const second = await seedScheduledAction({
          ruleId,
          type: ActionType.LABEL,
          fromOrganizationRule: false,
          fields,
        });

        await runEntry("queue", first);
        await runAfterCallbacks();
        const action = await prisma.action.findFirstOrThrow({
          where: { ruleId },
        });
        expect(action.labelId).toBe("label-fresh");
        await runEntry("queue", second);

        await expectRan([first, second]);
      });

      test("a stale id refreshed by another rule's run does not cancel a waiting label that has only that id", async () => {
        mailbox.staleLabelIds.set("label-stale", "label-fresh");
        const namedRuleId = await seedRuleWithAction({
          type: ActionType.LABEL,
          label: "Receipts",
          labelId: "label-stale",
        });
        const idOnlyRuleId = await seedRuleWithAction({
          type: ActionType.LABEL,
          labelId: "label-stale",
        });
        const named = await seedScheduledAction({
          ruleId: namedRuleId,
          type: ActionType.LABEL,
          fromOrganizationRule: false,
          fields: { label: "Receipts", labelId: "label-stale" },
        });
        const idOnly = await seedScheduledAction({
          ruleId: idOnlyRuleId,
          type: ActionType.LABEL,
          fromOrganizationRule: false,
          fields: { labelId: "label-stale" },
        });

        await runEntry("queue", named);
        await runAfterCallbacks();
        const action = await prisma.action.findFirstOrThrow({
          where: { ruleId: idOnlyRuleId },
        });
        expect(action.labelId).toBe("label-fresh");
        await runEntry("queue", idOnly);

        await expectRan([named, idOnly]);
        const idOnlyAction = await prisma.scheduledAction.findUniqueOrThrow({
          where: { id: idOnly },
        });
        expect(idOnlyAction.labelId).toBe("label-fresh");
      });

      test("the same label name in another mailbox keeps its own id and its waiting action runs", async () => {
        const otherAccountId = await seedAccount(OTHER_ACCOUNT_EMAIL);
        const ruleId = await seedRuleWithAction({
          type: ActionType.LABEL,
          label: "Receipts",
        });
        const otherRuleId = await seedRuleWithAction(
          {
            type: ActionType.LABEL,
            label: "Receipts",
            labelId: "label-other-mailbox",
          },
          otherAccountId,
        );
        const own = await seedScheduledAction({
          ruleId,
          type: ActionType.LABEL,
          fromOrganizationRule: false,
          fields: { label: "Receipts" },
        });
        const other = await seedScheduledAction({
          ruleId: otherRuleId,
          type: ActionType.LABEL,
          fromOrganizationRule: false,
          fields: { label: "Receipts", labelId: "label-other-mailbox" },
          accountId: otherAccountId,
        });

        await runEntry("queue", own);
        await runAfterCallbacks();
        await runEntry("queue", other);

        await expectRan([own, other]);
        const [ownAction, otherAction] = await Promise.all(
          [ruleId, otherRuleId].map((id) =>
            prisma.action.findFirstOrThrow({ where: { ruleId: id } }),
          ),
        );
        expect(ownAction.labelId).toBe("label-Receipts");
        expect(otherAction.labelId).toBe("label-other-mailbox");
      });

      test.each<{
        name: string;
        before: Record<string, string>;
        after: Record<string, string>;
      }>([
        {
          name: "with names",
          before: { label: "Label A", labelId: "label-a" },
          after: { label: "Label B", labelId: "label-b" },
        },
        {
          name: "without names",
          before: { labelId: "label-a" },
          after: { labelId: "label-b" },
        },
      ])("label A replaced by label B by the person, $name, is cancelled as changed", async ({
        before,
        after,
      }) => {
        const ruleId = await seedRuleWithAction({
          type: ActionType.LABEL,
          ...before,
        });
        const scheduledActionId = await seedScheduledAction({
          ruleId,
          type: ActionType.LABEL,
          fromOrganizationRule: false,
          fields: before,
        });

        await rules.replaceRuleWithResolvedActions({
          ruleId,
          emailAccountId,
          data: {},
          actions: [{ type: ActionType.LABEL, ...after, delayInMinutes: 60 }],
        });
        await expectCancelled(scheduledActionId, ACTION_CHANGED);

        await runEntry("queue", scheduledActionId);
        await expectCancelled(scheduledActionId, ACTION_CHANGED);
      });

      test("a folder replaced by another folder by the person is cancelled as changed", async () => {
        const ruleId = await seedRuleWithAction({
          type: ActionType.MOVE_FOLDER,
          folderName: "Folder A",
          folderId: "folder-a",
        });
        const scheduledActionId = await seedScheduledAction({
          ruleId,
          type: ActionType.MOVE_FOLDER,
          fromOrganizationRule: false,
          fields: { folderName: "Folder A", folderId: "folder-a" },
        });
        await prisma.action.updateMany({
          where: { ruleId },
          data: { folderName: "Folder B", folderId: "folder-b" },
        });

        await runEntry("queue", scheduledActionId);

        await expectCancelled(scheduledActionId, ACTION_CHANGED);
      });
    });

    describe("template fields", () => {
      test("a waiting action with no stored value is cancelled once the field becomes a template", async () => {
        const ruleId = await seedRuleWithAction({
          type: ActionType.REPLY,
          content: "{{write a reply}}",
        });
        const scheduledActionId = await seedScheduledAction({
          ruleId,
          type: ActionType.REPLY,
          fromOrganizationRule: false,
          fields: {},
        });

        await runEntry("queue", scheduledActionId);

        await expectCancelled(scheduledActionId, ACTION_CHANGED);
      });

      test("an empty text the AI wrote for a template still runs", async () => {
        const ruleId = await seedRuleWithAction({
          type: ActionType.REPLY,
          content: "{{write a reply}}",
        });
        const scheduledActionId = await seedScheduledAction({
          ruleId,
          type: ActionType.REPLY,
          fromOrganizationRule: false,
          fields: { content: "" },
        });

        await runEntry("queue", scheduledActionId);

        await expectRan([scheduledActionId]);
      });

      test.each([
        {
          name: "%",
          template: "Save 50% {{write the offer}}",
          stored: "Save 50% today",
        },
        { name: "_", template: "ref_{{write the number}}", stored: "ref_42" },
        {
          name: "\\",
          template: "C:\\{{write the path}}",
          stored: "C:\\made-up",
        },
      ])("$name next to a template keeps its own meaning and still runs", async ({
        template,
        stored,
      }) => {
        const ruleId = await seedRuleWithAction({
          type: ActionType.REPLY,
          content: template,
        });
        const scheduledActionId = await seedScheduledAction({
          ruleId,
          type: ActionType.REPLY,
          fromOrganizationRule: false,
          fields: { content: stored },
        });

        await runEntry("queue", scheduledActionId);

        await expectRan([scheduledActionId]);
      });

      test.each([
        {
          name: "%",
          template: "Save 50% {{write the offer}}",
          stored: "Save 50 dollars today",
        },
        { name: "_", template: "ref_{{write the number}}", stored: "refX42" },
        { name: "\\", template: "C:\\{{write the path}}", stored: "C:made-up" },
      ])("$name next to a template is not a wildcard, so other text is cancelled as changed", async ({
        template,
        stored,
      }) => {
        const ruleId = await seedRuleWithAction({
          type: ActionType.REPLY,
          content: template,
        });
        const scheduledActionId = await seedScheduledAction({
          ruleId,
          type: ActionType.REPLY,
          fromOrganizationRule: false,
          fields: { content: stored },
        });

        await runEntry("queue", scheduledActionId);

        await expectCancelled(scheduledActionId, ACTION_CHANGED);
      });
    });

    describe("an action a team rule may not take", () => {
      test.each([
        { origin: true, reason: ORGANIZATION_RULE_BLOCKED_ACTION_MESSAGE },
        {
          origin: null,
          reason: "Delayed action skipped because its rule origin is unknown",
        },
      ])("is cancelled with its reason (origin $origin)", async ({
        origin,
        reason,
      }) => {
        const ruleId = await seedRuleWithAction(actionFor(ActionType.REPLY));
        const scheduledActionId = await seedScheduledAction({
          ruleId,
          type: ActionType.REPLY,
          fromOrganizationRule: origin,
        });

        await runEntry("queue", scheduledActionId);

        await expectCancelled(scheduledActionId, reason);
      });

      test("a stop between its writes leaves no cancelled action without its reason", async () => {
        const ruleId = await seedRuleWithAction(actionFor(ActionType.REPLY));
        const scheduledActionId = await seedScheduledAction({
          ruleId,
          type: ActionType.REPLY,
          fromOrganizationRule: true,
        });
        const findRun = prisma.executedRule.findUnique.bind(
          prisma.executedRule,
        );
        // Lets the origin check read the run, then stops every later write.
        const stops = [
          vi.spyOn(prisma.executedRule, "update"),
          vi.spyOn(prisma.executedRule, "findUnique"),
        ];
        stops[0].mockRejectedValue(new Error("Made-up stop"));
        stops[1].mockImplementation(((args: never) => {
          if (JSON.stringify(args).includes("fromOrganizationRule")) {
            return findRun(args);
          }
          throw new Error("Made-up stop");
        }) as never);

        try {
          await runEntry("queue", scheduledActionId).catch(() => undefined);
        } finally {
          for (const stop of stops) stop.mockRestore();
        }

        await expectAllOrNothing(
          scheduledActionId,
          ORGANIZATION_RULE_BLOCKED_ACTION_MESSAGE,
        );
      });
    });

    async function seedRuleWithAction(
      action: { type: ActionType } & Record<string, string | undefined>,
      accountId = emailAccountId,
    ) {
      const rule = await prisma.rule.create({
        data: {
          emailAccountId: accountId,
          name: `Made-up rule ${crypto.randomUUID()}`,
          instructions: "Made-up instructions",
          actions: { create: [{ ...action, delayInMinutes: 60 }] },
        },
      });
      return rule.id;
    }

    async function expectRan(scheduledActionIds: string[]) {
      expect(sends.count).toBe(scheduledActionIds.length);
      const actions = await prisma.scheduledAction.findMany({
        where: { id: { in: scheduledActionIds } },
      });
      expect(actions.map((a) => a.status)).toEqual(
        scheduledActionIds.map(() => ScheduledActionStatus.COMPLETED),
      );
    }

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

    // Either the cancel and its reason both landed, or neither did.
    async function expectAllOrNothing(
      scheduledActionId: string,
      reason: string,
    ) {
      expect(sends.count).toBe(0);
      const action = await prisma.scheduledAction.findUniqueOrThrow({
        where: { id: scheduledActionId },
        include: { executedRule: true },
      });
      if (action.status === ScheduledActionStatus.PENDING) {
        expect(action.executedRule.status).toBe(ExecutedRuleStatus.APPLYING);
        expect(action.executedRule.reason).toBeNull();
        return;
      }
      expect(action.status).toBe(ScheduledActionStatus.CANCELLED);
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
        include: { actions: true },
      });
      const scheduledActionId = await seedScheduledAction({
        ruleId: copy.id,
        type: ActionType.LABEL,
        fromOrganizationRule: true,
        fields: withoutType(teamLabelAction(copy)),
      });
      return { ruleId: copy.id, scheduledActionId };
    }

    async function seedScheduledAction({
      ruleId,
      type,
      fromOrganizationRule,
      fields = withoutType(actionFor(type)),
      accountId = emailAccountId,
    }: {
      ruleId: string;
      type: ActionType;
      fromOrganizationRule: boolean | null;
      fields?: Record<string, string>;
      accountId?: string;
    }) {
      const messageId = `message-${crypto.randomUUID()}`;
      const executedRule = await prisma.executedRule.create({
        data: {
          emailAccountId: accountId,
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
          emailAccountId: accountId,
          messageId,
          threadId: "thread-1",
          actionType: type,
          scheduledFor: new Date(Date.now() - 60_000),
          ...fields,
        },
      });
      return scheduledAction.id;
    }

    async function seedAccount(email = ACCOUNT_EMAIL) {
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
        data: { accountId: account.id, email, userId: user.id },
      });
      if (email === ACCOUNT_EMAIL) {
        session.current = { user: { id: user.id, email } };
      }
      return emailAccount.id;
    }

    // Runs what the app does after a response, such as filling in ids.
    async function runAfterCallbacks() {
      while (afterCallbacks.length > 0) {
        await afterCallbacks.shift()?.();
      }
    }

    async function cleanUp() {
      await prisma.organization.deleteMany({
        where: { slug: ORGANIZATION_SLUG },
      });
      await prisma.user.deleteMany({
        where: { email: { in: [ACCOUNT_EMAIL, OTHER_ACCOUNT_EMAIL] } },
      });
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

function withoutType<T extends { type: ActionType }>({
  type: _type,
  ...fields
}: T) {
  return fields as Record<string, string>;
}

// The stored fields are those of the member's copy, as the run wrote them.
function teamLabelAction(copy: {
  actions: { type: ActionType; label: string | null; labelId: string | null }[];
}) {
  const action = copy.actions.find((a) => a.type === ActionType.LABEL);
  return {
    type: ActionType.LABEL,
    ...(action?.label != null && { label: action.label }),
    ...(action?.labelId != null && { labelId: action.labelId }),
  };
}
