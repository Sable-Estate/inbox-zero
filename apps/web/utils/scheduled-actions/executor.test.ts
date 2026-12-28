import { describe, it, expect, vi, beforeEach } from "vitest";
import { Prisma } from "@/generated/prisma/client";
import {
  ActionType,
  ExecutedActionStatus,
  ExecutedRuleStatus,
  ScheduledActionStatus,
} from "@/generated/prisma/enums";
import { runActionFunction } from "@/utils/ai/actions";
import { createEmailProvider } from "@/utils/email/provider";
import { getEmailAccountWithAiAndTokens } from "@/utils/user/get";
import { createTestLogger } from "@/__tests__/helpers";
import prisma from "@/utils/__mocks__/prisma";
import {
  ORGANIZATION_RULE_ACTION_TYPES,
  ORGANIZATION_RULE_BLOCKED_ACTION_MESSAGE,
} from "@/utils/organizations/rule-action-types";
import { executeScheduledAction } from "./executor";
import {
  ACTION_REMOVED_REASON,
  RULE_DELETED_REASON,
  RULE_SWITCHED_OFF_REASON,
} from "./rule-run-status";

const logger = createTestLogger();
const failedScheduledActionReason = "One or more scheduled actions failed";

vi.mock("@/utils/prisma");
vi.mock("@/utils/user/get", () => ({
  getEmailAccountWithAiAndTokens: vi.fn(),
}));
vi.mock("@/utils/ai/actions", () => ({
  runActionFunction: vi.fn(),
}));
vi.mock("@/utils/email/provider", () => ({
  createEmailProvider: vi.fn().mockResolvedValue({
    getMessage: vi.fn().mockResolvedValue({
      externalUrl: "https://outlook.office.com/owa/?ItemID=scheduled-1",
      id: "msg-123",
      threadId: "thread-123",
      headers: {},
      textPlain: "test content",
      textHtml: "<p>test content</p>",
      attachments: [],
      internalDate: "1234567890",
      snippet: "",
      historyId: "",
      inline: [],
      isReplyInThread: false,
      subject: "Test Subject",
      date: "2024-01-01T00:00:00Z",
    }),
  }),
}));

describe("executor", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getEmailAccountWithAiAndTokens).mockResolvedValue(
      mockEmailAccount as any,
    );
    vi.mocked(runActionFunction).mockResolvedValue(undefined);
    mockExecutedRuleFind();
  });

  describe("executeScheduledAction", () => {
    it("preserves the provider link when executing a delayed action", async () => {
      mockScheduledActionUpdate(ScheduledActionStatus.COMPLETED);
      mockExecutedActionCreate();
      mockExecutedRuleFind();
      mockCompletionCounts({ pendingActions: 0, failedActions: 0 });
      mockExecutedRuleUpdate(ExecutedRuleStatus.APPLIED);

      const result = await executeScheduledAction(
        mockScheduledAction,
        await getMockEmailProvider(),
        logger,
      );

      expect(result.success).toBe(true);
      expect(runActionFunction).toHaveBeenCalledWith(
        expect.objectContaining({
          email: expect.objectContaining({
            externalUrl: "https://outlook.office.com/owa/?ItemID=scheduled-1",
          }),
        }),
      );
      expect(prisma.scheduledAction.update).toHaveBeenCalledWith({
        where: { id: "scheduled-action-123" },
        data: {
          status: ScheduledActionStatus.COMPLETED,
          executedAt: expect.any(Date),
          executedActionId: "executed-action-123",
        },
      });
      expect(prisma.executedAction.update).toHaveBeenCalledWith({
        where: { id: "executed-action-123" },
        data: {
          executionStatus: ExecutedActionStatus.SUCCEEDED,
          executedAt: expect.any(Date),
          executionError: Prisma.DbNull,
        },
      });
      expectExecutedRuleStatus(ExecutedRuleStatus.APPLIED);
    });

    it("persists provider message IDs for delayed sending actions", async () => {
      mockScheduledActionUpdate(ScheduledActionStatus.COMPLETED);
      mockExecutedActionCreate({ type: ActionType.REPLY });
      mockExecutedRuleFind();
      mockCompletionCounts({ pendingActions: 0, failedActions: 0 });
      mockExecutedRuleUpdate(ExecutedRuleStatus.APPLIED);
      vi.mocked(runActionFunction).mockResolvedValue({
        sentMessageIds: ["sent-message-1"],
      });

      await executeScheduledAction(
        { ...mockScheduledAction, actionType: ActionType.REPLY },
        await getMockEmailProvider(),
        logger,
      );

      expect(prisma.executedAction.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          executionStartedAt: expect.any(Date),
        }),
      });
      expect(prisma.executedAction.update).toHaveBeenCalledWith({
        where: { id: "executed-action-123" },
        data: {
          executionStatus: ExecutedActionStatus.SUCCEEDED,
          executedAt: expect.any(Date),
          executionError: Prisma.DbNull,
          sentMessageIds: ["sent-message-1"],
        },
      });
    });

    it("records skipped delayed actions without failing the scheduled action", async () => {
      mockScheduledActionUpdate(ScheduledActionStatus.COMPLETED);
      mockExecutedActionCreate({ type: ActionType.FORWARD });
      mockExecutedRuleFind();
      mockCompletionCounts({ pendingActions: 0, failedActions: 0 });
      mockExecutedRuleUpdate(ExecutedRuleStatus.APPLIED);
      vi.mocked(runActionFunction).mockResolvedValue({
        skipped: true,
        reason: "NO_NEW_FORWARD_RECIPIENTS",
      });

      const result = await executeScheduledAction(
        { ...mockScheduledAction, actionType: ActionType.FORWARD },
        await getMockEmailProvider(),
        logger,
      );

      expect(result.success).toBe(true);
      expect(prisma.executedAction.update).toHaveBeenCalledWith({
        where: { id: "executed-action-123" },
        data: {
          executionStatus: ExecutedActionStatus.SKIPPED,
          executedAt: expect.any(Date),
          executionError: Prisma.DbNull,
        },
      });
      expectExecutedRuleStatus(ExecutedRuleStatus.APPLIED);
    });

    it.each([
      {
        name: "move to folder",
        fields: {
          actionType: ActionType.MOVE_FOLDER,
          folderName: "Receipts",
          folderId: "folder-receipts",
        },
        expected: { folderName: "Receipts", folderId: "folder-receipts" },
      },
      {
        name: "label",
        fields: {
          actionType: ActionType.LABEL,
          label: "Receipts",
          labelId: "Label_42",
        },
        expected: { label: "Receipts", labelId: "Label_42" },
      },
    ])("runs a delayed $name action with its saved target", async ({
      fields,
      expected,
    }) => {
      const scheduledAction = {
        ...mockScheduledAction,
        labelId: null,
        folderName: null,
        folderId: null,
        ...fields,
      };
      mockScheduledActionUpdate(
        ScheduledActionStatus.COMPLETED,
        scheduledAction,
      );
      // Echo what the executor stores, since that row is what the action runs on.
      prisma.executedAction.create.mockImplementation(
        ({ data }: { data: object }) =>
          ({ id: "executed-action-123", ...data }) as any,
      );
      mockExecutedRuleFind();
      mockCompletionCounts({ pendingActions: 0, failedActions: 0 });
      mockExecutedRuleUpdate(ExecutedRuleStatus.APPLIED);

      await executeScheduledAction(
        scheduledAction,
        await getMockEmailProvider(),
        logger,
      );

      expect(prisma.executedAction.create).toHaveBeenCalledWith({
        data: expect.objectContaining(expected),
      });
      expect(runActionFunction).toHaveBeenCalledWith(
        expect.objectContaining({
          action: expect.objectContaining({
            type: fields.actionType,
            ...expected,
          }),
        }),
      );
    });

    it("forwards selectedAttachments into the executed action", async () => {
      const selectedAttachments = [
        {
          fileId: "drive-file-1",
          name: "proposal.pdf",
          mimeType: "application/pdf",
        },
      ];
      const scheduledActionWithAttachments = {
        ...mockScheduledAction,
        actionType: ActionType.REPLY,
        content: "Reply with attachment",
        selectedAttachments,
      };

      mockScheduledActionUpdate(
        ScheduledActionStatus.COMPLETED,
        scheduledActionWithAttachments,
      );
      mockExecutedActionCreate({
        type: ActionType.REPLY,
        content: "Reply with attachment",
        selectedAttachments,
      });
      mockExecutedRuleFind();
      mockCompletionCounts({ pendingActions: 0, failedActions: 0 });
      mockExecutedRuleUpdate(ExecutedRuleStatus.APPLIED);

      await executeScheduledAction(
        scheduledActionWithAttachments,
        await getMockEmailProvider(),
        logger,
      );

      expect(prisma.executedAction.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          type: ActionType.REPLY,
          content: "Reply with attachment",
          selectedAttachments,
        }),
      });
    });

    it("should complete the ExecutedRule when the email no longer exists", async () => {
      const emailProvider = await getMockEmailProvider();
      (emailProvider.getMessage as any).mockResolvedValueOnce(null);
      mockScheduledActionUpdate(ScheduledActionStatus.COMPLETED);
      mockCompletionCounts({ pendingActions: 0, failedActions: 0 });
      mockExecutedRuleUpdate(ExecutedRuleStatus.APPLIED);

      const result = await executeScheduledAction(
        mockScheduledAction,
        emailProvider,
        logger,
      );

      expect(result).toEqual({
        success: true,
        reason: "Email no longer exists",
      });
      expect(prisma.scheduledAction.update).toHaveBeenCalledWith({
        where: { id: "scheduled-action-123" },
        data: {
          status: ScheduledActionStatus.COMPLETED,
          executedAt: expect.any(Date),
          executedActionId: undefined,
        },
      });
      expectExecutedRuleStatus(ExecutedRuleStatus.APPLIED);
    });

    it("should handle execution errors and mark as failed", async () => {
      mockScheduledActionUpdate(ScheduledActionStatus.FAILED);
      mockExecutedActionCreate();
      mockExecutedRuleFind();
      mockCompletionCounts({ pendingActions: 0, failedActions: 1 });
      mockExecutedRuleUpdate(
        ExecutedRuleStatus.ERROR,
        failedScheduledActionReason,
      );
      vi.mocked(runActionFunction).mockRejectedValue(
        Object.assign(new Error("Execution failed"), {
          code: "ErrorTimeout",
          statusCode: 504,
          requestId: "graph-request-456",
          sentMessageIds: ["sent-message-before-failure"],
        }),
      );

      const result = await executeScheduledAction(
        mockScheduledAction,
        await getMockEmailProvider(),
        logger,
      );

      expect(result.success).toBe(false);
      expect(prisma.scheduledAction.update).toHaveBeenCalledWith({
        where: { id: "scheduled-action-123" },
        data: { status: ScheduledActionStatus.FAILED },
      });
      expect(prisma.executedAction.update).toHaveBeenCalledTimes(1);
      expect(prisma.executedAction.update).toHaveBeenCalledWith({
        where: { id: "executed-action-123" },
        data: {
          executionStatus: ExecutedActionStatus.FAILED,
          executedAt: expect.any(Date),
          executionError: {
            code: "ErrorTimeout",
            message: "Execution failed",
            stack: expect.stringContaining("Execution failed"),
            statusCode: 504,
            requestId: "graph-request-456",
          },
          sentMessageIds: ["sent-message-before-failure"],
        },
      });
      expectExecutedRuleStatus(
        ExecutedRuleStatus.ERROR,
        failedScheduledActionReason,
      );
    });

    it("marks the scheduled action as failed when the action reports failure", async () => {
      const scheduledNotificationAction = {
        ...mockScheduledAction,
        actionType: ActionType.NOTIFY_SENDER,
      };
      mockScheduledActionUpdate(
        ScheduledActionStatus.FAILED,
        scheduledNotificationAction,
      );
      mockExecutedActionCreate({ type: ActionType.NOTIFY_SENDER });
      mockExecutedRuleFind();
      mockCompletionCounts({ pendingActions: 0, failedActions: 1 });
      mockExecutedRuleUpdate(
        ExecutedRuleStatus.ERROR,
        failedScheduledActionReason,
      );
      vi.mocked(runActionFunction).mockResolvedValue({
        success: false,
        errorCode: "SEND_FAILED",
      });

      const result = await executeScheduledAction(
        scheduledNotificationAction,
        await getMockEmailProvider(),
        logger,
      );

      expect(result.success).toBe(false);
      expect(prisma.scheduledAction.update).toHaveBeenCalledWith({
        where: { id: "scheduled-action-123" },
        data: { status: ScheduledActionStatus.FAILED },
      });
      expect(prisma.executedAction.update).toHaveBeenCalledWith({
        where: { id: "executed-action-123" },
        data: {
          executionStatus: ExecutedActionStatus.FAILED,
          executedAt: expect.any(Date),
          executionError: {
            code: "SEND_FAILED",
            message: "Action reported failure",
            stack: null,
            statusCode: null,
            requestId: null,
          },
        },
      });
      expectExecutedRuleStatus(
        ExecutedRuleStatus.ERROR,
        failedScheduledActionReason,
      );
    });

    it("links a deliberately skipped action to the completed scheduled action", async () => {
      const scheduledNotificationAction = {
        ...mockScheduledAction,
        actionType: ActionType.NOTIFY_SENDER,
      };
      mockScheduledActionUpdate(
        ScheduledActionStatus.COMPLETED,
        scheduledNotificationAction,
      );
      mockExecutedActionCreate({ type: ActionType.NOTIFY_SENDER });
      mockExecutedRuleFind();
      mockCompletionCounts({ pendingActions: 0, failedActions: 0 });
      mockExecutedRuleUpdate(ExecutedRuleStatus.APPLIED);
      vi.mocked(runActionFunction).mockResolvedValue({ skipped: true });

      const result = await executeScheduledAction(
        scheduledNotificationAction,
        await getMockEmailProvider(),
        logger,
      );

      expect(result).toEqual({
        success: true,
        executedActionId: "executed-action-123",
      });
      expect(prisma.scheduledAction.update).toHaveBeenCalledWith({
        where: { id: "scheduled-action-123" },
        data: {
          status: ScheduledActionStatus.COMPLETED,
          executedAt: expect.any(Date),
          executedActionId: "executed-action-123",
        },
      });
      expect(prisma.executedAction.update).toHaveBeenCalledWith({
        where: { id: "executed-action-123" },
        data: {
          executionStatus: ExecutedActionStatus.SKIPPED,
          executedAt: expect.any(Date),
          executionError: Prisma.DbNull,
        },
      });
      expectExecutedRuleStatus(ExecutedRuleStatus.APPLIED);
    });

    it("should handle account not found errors", async () => {
      mockScheduledActionUpdate(ScheduledActionStatus.FAILED);
      mockCompletionCounts({ pendingActions: 0, failedActions: 1 });
      mockExecutedRuleUpdate(
        ExecutedRuleStatus.ERROR,
        failedScheduledActionReason,
      );
      vi.mocked(getEmailAccountWithAiAndTokens).mockResolvedValue(null);

      const result = await executeScheduledAction(
        mockScheduledAction,
        await getMockEmailProvider(),
        logger,
      );

      expect(result.success).toBe(false);
      expect(prisma.scheduledAction.update).toHaveBeenCalledWith({
        where: { id: "scheduled-action-123" },
        data: { status: ScheduledActionStatus.FAILED },
      });
      expectExecutedRuleStatus(
        ExecutedRuleStatus.ERROR,
        failedScheduledActionReason,
      );
    });

    it("should transition ExecutedRule to ERROR when some actions fail and others succeed", async () => {
      mockScheduledActionUpdate(ScheduledActionStatus.COMPLETED);
      mockExecutedActionCreate({ id: "executed-action-456" });
      mockExecutedRuleFind();
      mockCompletionCounts({ pendingActions: 0, failedActions: 2 });
      mockExecutedRuleUpdate(
        ExecutedRuleStatus.ERROR,
        failedScheduledActionReason,
      );

      const result = await executeScheduledAction(
        mockScheduledAction,
        await getMockEmailProvider(),
        logger,
      );

      expect(result.success).toBe(true);
      expectExecutedRuleStatus(
        ExecutedRuleStatus.ERROR,
        failedScheduledActionReason,
      );
    });

    it("should not update ExecutedRule status when actions are still pending", async () => {
      mockScheduledActionUpdate(ScheduledActionStatus.COMPLETED);
      mockExecutedActionCreate({ id: "executed-action-101" });
      mockExecutedRuleFind();
      mockCompletionCounts({ pendingActions: 2 });

      const result = await executeScheduledAction(
        mockScheduledAction,
        await getMockEmailProvider(),
        logger,
      );

      expect(result.success).toBe(true);
      expect(prisma.executedRule.update).not.toHaveBeenCalled();
    });
    describe.each([
      ActionType.REPLY,
      ActionType.FORWARD,
      ActionType.SEND_EMAIL,
      ActionType.CALL_WEBHOOK,
    ])("delayed %s", (actionType) => {
      const delayedAction = { ...mockScheduledAction, actionType };

      it("is cancelled and not run when its team rule was deleted", async () => {
        mockExecutedRuleFindWithOrigin(true, null);
        mockScheduledActionUpdate(ScheduledActionStatus.CANCELLED);
        mockCompletionCounts({ pendingActions: 0, failedActions: 0 });
        prisma.executedAction.count.mockResolvedValue(0);
        mockExecutedRuleUpdate(ExecutedRuleStatus.SKIPPED);

        const result = await executeScheduledAction(
          delayedAction,
          await getMockEmailProvider(),
          logger,
        );

        expect(result).toEqual({ success: true, cancelled: true });
        expect(runActionFunction).not.toHaveBeenCalled();
        expect(prisma.executedAction.create).not.toHaveBeenCalled();
        expect(prisma.scheduledAction.update).toHaveBeenCalledWith({
          where: { id: "scheduled-action-123" },
          data: { status: ScheduledActionStatus.CANCELLED },
        });
        expectExecutedRuleStatus(
          ExecutedRuleStatus.SKIPPED,
          "Team rules sort and draft. They can't reply, forward, send or call a web address.",
        );
      });

      it("is cancelled and not run when its personal rule was deleted", async () => {
        mockExecutedRuleFindWithOrigin(false, null);
        mockScheduledActionUpdate(ScheduledActionStatus.CANCELLED);
        mockCompletionCounts({ pendingActions: 0, failedActions: 0 });
        prisma.executedAction.count.mockResolvedValue(0);
        mockExecutedRuleUpdate(ExecutedRuleStatus.SKIPPED);

        const result = await executeScheduledAction(
          delayedAction,
          await getMockEmailProvider(),
          logger,
        );

        expect(result).toEqual({ success: true, cancelled: true });
        expect(runActionFunction).not.toHaveBeenCalled();
        expect(prisma.executedAction.create).not.toHaveBeenCalled();
        expectExecutedRuleStatus(
          ExecutedRuleStatus.SKIPPED,
          RULE_DELETED_REASON,
        );
      });

      it("is skipped when an old row has no rule and no recorded origin", async () => {
        mockExecutedRuleFindWithOrigin(null, null);
        mockScheduledActionUpdate(ScheduledActionStatus.CANCELLED);
        mockCompletionCounts({ pendingActions: 0, failedActions: 0 });
        prisma.executedAction.count.mockResolvedValue(0);
        mockExecutedRuleUpdate(ExecutedRuleStatus.SKIPPED);

        const result = await executeScheduledAction(
          delayedAction,
          await getMockEmailProvider(),
          logger,
        );

        expect(result).toEqual({ success: true, cancelled: true });
        expect(runActionFunction).not.toHaveBeenCalled();
        expect(prisma.executedAction.create).not.toHaveBeenCalled();
        expectExecutedRuleStatus(
          ExecutedRuleStatus.SKIPPED,
          "Delayed action skipped because its rule origin is unknown",
        );
      });
    });

    describe.each([
      ActionType.REPLY,
      ActionType.SEND_EMAIL,
      ActionType.FORWARD,
      ActionType.LABEL,
    ])("delayed %s whose rule is no longer active", (actionType) => {
      const delayedAction = { ...mockScheduledAction, actionType };

      it.each([
        {
          state: "switched off",
          rule: { ...activeRule, enabled: false },
          reason: RULE_SWITCHED_OFF_REASON,
        },
        { state: "deleted", rule: null, reason: RULE_DELETED_REASON },
        {
          state: "without this action",
          rule: {
            enabled: true,
            actions: [{ type: ActionType.ARCHIVE }],
          },
          reason: ACTION_REMOVED_REASON,
        },
      ])("is cancelled, never sent, when its rule is $state", async ({
        rule,
        reason,
      }) => {
        mockExecutedRuleFindWithOrigin(false, rule);
        const emailProvider = await getMockEmailProvider();
        mockScheduledActionUpdate(ScheduledActionStatus.CANCELLED);
        mockCompletionCounts({ pendingActions: 0, failedActions: 0 });
        prisma.executedAction.count.mockResolvedValue(0);
        mockExecutedRuleUpdate(ExecutedRuleStatus.SKIPPED);

        const result = await executeScheduledAction(
          delayedAction,
          emailProvider,
          logger,
        );

        expect(result).toEqual({ success: true, cancelled: true });
        expect(runActionFunction).not.toHaveBeenCalled();
        expect(prisma.executedAction.create).not.toHaveBeenCalled();
        expect(emailProvider.getMessage).not.toHaveBeenCalled();
        expect(prisma.scheduledAction.update).toHaveBeenCalledTimes(1);
        expect(prisma.scheduledAction.update).toHaveBeenCalledWith({
          where: { id: "scheduled-action-123" },
          data: { status: ScheduledActionStatus.CANCELLED },
        });
        expect(prisma.executedRule.update).toHaveBeenCalledWith({
          where: { id: "rule-123" },
          data: { reason },
        });
        expectExecutedRuleStatus(ExecutedRuleStatus.SKIPPED, reason);
      });

      it("is cancelled when its rule is switched off while the email is read", async () => {
        mockExecutedRuleFindWithOrigin(false);
        const emailProvider = await getMockEmailProvider();
        const getMessage = vi.mocked(emailProvider.getMessage);
        const message = await getMessage("msg-123");
        getMessage.mockClear();
        getMessage.mockImplementationOnce(async () => {
          mockExecutedRuleFindWithOrigin(false, {
            ...activeRule,
            enabled: false,
          });
          return message;
        });
        mockScheduledActionUpdate(ScheduledActionStatus.CANCELLED);
        mockCompletionCounts({ pendingActions: 0, failedActions: 0 });
        prisma.executedAction.count.mockResolvedValue(0);
        mockExecutedRuleUpdate(ExecutedRuleStatus.SKIPPED);

        const result = await executeScheduledAction(
          delayedAction,
          emailProvider,
          logger,
        );

        expect(getMessage).toHaveBeenCalledTimes(1);
        expect(result).toEqual({ success: true, cancelled: true });
        expect(runActionFunction).not.toHaveBeenCalled();
        expect(prisma.executedAction.create).not.toHaveBeenCalled();
        expectExecutedRuleStatus(
          ExecutedRuleStatus.SKIPPED,
          RULE_SWITCHED_OFF_REASON,
        );
      });

      it("keeps the history of actions that already ran and adds the reason", async () => {
        prisma.executedRule.findUnique.mockResolvedValue({
          id: "rule-123",
          fromOrganizationRule: false,
          reason: "Matches the newsletter rule",
          rule: { ...activeRule, enabled: false },
        } as any);
        mockScheduledActionUpdate(ScheduledActionStatus.CANCELLED);
        mockCompletionCounts({ pendingActions: 0, failedActions: 0 });
        prisma.executedAction.count.mockResolvedValue(1);
        mockExecutedRuleUpdate(ExecutedRuleStatus.APPLIED);

        const result = await executeScheduledAction(
          delayedAction,
          await getMockEmailProvider(),
          logger,
        );

        expect(result).toEqual({ success: true, cancelled: true });
        expect(runActionFunction).not.toHaveBeenCalled();
        expect(prisma.executedRule.update).toHaveBeenCalledWith({
          where: { id: "rule-123" },
          data: {
            reason: `Matches the newsletter rule\n${RULE_SWITCHED_OFF_REASON}`,
          },
        });
        expectExecutedRuleStatus(ExecutedRuleStatus.APPLIED);
      });
    });

    describe.each(
      Object.values(ActionType),
    )("delayed %s and the team allow list", (actionType) => {
      const allowed = (
        ORGANIZATION_RULE_ACTION_TYPES as readonly ActionType[]
      ).includes(actionType);
      const delayedAction = { ...mockScheduledAction, actionType };

      it.each([
        { origin: true, reason: ORGANIZATION_RULE_BLOCKED_ACTION_MESSAGE },
        {
          origin: null,
          reason: "Delayed action skipped because its rule origin is unknown",
        },
      ])("with origin $origin, runs exactly when the allow list names it", async ({
        origin,
        reason,
      }) => {
        mockExecutedRuleFindWithOrigin(origin);
        if (allowed) {
          mockScheduledActionUpdate(ScheduledActionStatus.COMPLETED);
          mockExecutedActionCreate({ type: actionType });
          mockCompletionCounts({ pendingActions: 0, failedActions: 0 });
          mockExecutedRuleUpdate(ExecutedRuleStatus.APPLIED);

          const result = await executeScheduledAction(
            delayedAction,
            await getMockEmailProvider(),
            logger,
          );

          expect(result.success).toBe(true);
          expect(runActionFunction).toHaveBeenCalledTimes(1);
        } else {
          mockScheduledActionUpdate(ScheduledActionStatus.CANCELLED);
          mockCompletionCounts({ pendingActions: 0, failedActions: 0 });
          prisma.executedAction.count.mockResolvedValue(0);
          mockExecutedRuleUpdate(ExecutedRuleStatus.SKIPPED);

          const result = await executeScheduledAction(
            delayedAction,
            await getMockEmailProvider(),
            logger,
          );

          expect(result).toEqual({ success: true, cancelled: true });
          expect(runActionFunction).not.toHaveBeenCalled();
          expect(prisma.executedAction.create).not.toHaveBeenCalled();
          expectExecutedRuleStatus(ExecutedRuleStatus.SKIPPED, reason);
        }
      });

      it("still runs for a personal rule whatever the type", async () => {
        mockExecutedRuleFindWithOrigin(false);
        mockScheduledActionUpdate(ScheduledActionStatus.COMPLETED);
        mockExecutedActionCreate({ type: actionType });
        mockCompletionCounts({ pendingActions: 0, failedActions: 0 });
        mockExecutedRuleUpdate(ExecutedRuleStatus.APPLIED);

        const result = await executeScheduledAction(
          delayedAction,
          await getMockEmailProvider(),
          logger,
        );

        expect(result.success).toBe(true);
        expect(runActionFunction).toHaveBeenCalledTimes(1);
      });
    });
  });
});

const activeRule = {
  enabled: true,
  actions: Object.values(ActionType).map((type) => ({ type })),
};

const mockEmailAccount = {
  id: "account-123",
  userId: "user-123",
  email: "test@example.com",
  tokens: {
    access_token: "token",
    refresh_token: "refresh",
    expires_at: Date.now() + 3_600_000,
  },
};

const mockScheduledAction = {
  id: "scheduled-action-123",
  executedRuleId: "rule-123",
  actionType: ActionType.ARCHIVE,
  messageId: "msg-123",
  threadId: "thread-123",
  emailAccountId: "account-123",
  scheduledFor: new Date("2024-01-01T12:00:00Z"),
  status: ScheduledActionStatus.PENDING,
  label: null,
  subject: null,
  content: null,
  to: null,
  cc: null,
  bcc: null,
  url: null,
  staticAttachments: null,
  selectedAttachments: null,
  createdAt: new Date(),
  updatedAt: new Date(),
  executedAt: null,
  executedActionId: null,
} as any;

async function getMockEmailProvider() {
  return createEmailProvider({
    emailAccountId: "account-123",
    provider: "google",
  });
}

function mockScheduledActionUpdate(
  status: ScheduledActionStatus,
  scheduledAction = mockScheduledAction,
) {
  prisma.scheduledAction.update.mockResolvedValue({
    ...scheduledAction,
    status,
  } as any);
}

function mockExecutedActionCreate(overrides = {}) {
  prisma.executedAction.create.mockResolvedValue({
    id: "executed-action-123",
    type: ActionType.ARCHIVE,
    label: null,
    labelId: null,
    folderName: null,
    folderId: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    executedRuleId: "rule-123",
    subject: null,
    content: null,
    to: null,
    cc: null,
    bcc: null,
    url: null,
    draftId: null,
    draftStatus: null,
    ...overrides,
  });
}

function mockExecutedRuleFind(rule: unknown = activeRule) {
  prisma.executedRule.findUnique.mockResolvedValue({
    id: "rule-123",
    createdAt: new Date(),
    updatedAt: new Date(),
    messageId: "msg-123",
    threadId: "thread-123",
    emailAccountId: "account-123",
    status: ExecutedRuleStatus.APPLYING,
    automated: true,
    reason: null,
    ruleId: "rule-1",
    rule,
  } as any);
}

function mockCompletionCounts({
  pendingActions,
  failedActions = 0,
}: {
  pendingActions: number;
  failedActions?: number;
}) {
  prisma.scheduledAction.count.mockResolvedValueOnce(pendingActions);
  if (pendingActions === 0) {
    prisma.scheduledAction.count.mockResolvedValueOnce(failedActions);
  }
}

function mockExecutedRuleUpdate(
  status: ExecutedRuleStatus,
  reason: string | null = null,
) {
  prisma.executedRule.update.mockResolvedValue({
    id: "rule-123",
    createdAt: new Date(),
    updatedAt: new Date(),
    messageId: "msg-123",
    threadId: "thread-123",
    emailAccountId: "account-123",
    status,
    automated: true,
    reason,
    ruleId: null,
    matchMetadata: null,
  });
}

function expectExecutedRuleStatus(status: ExecutedRuleStatus, reason?: string) {
  expect(prisma.executedRule.update).toHaveBeenCalledWith({
    where: { id: "rule-123" },
    data: reason ? { status, reason } : { status },
  });
}

function mockExecutedRuleFindWithOrigin(
  fromOrganizationRule: boolean | null,
  rule: unknown = activeRule,
) {
  prisma.executedRule.findUnique.mockResolvedValue({
    id: "rule-123",
    messageId: "msg-123",
    emailAccountId: "account-123",
    status: ExecutedRuleStatus.APPLYING,
    fromOrganizationRule,
    rule,
  } as any);
}
