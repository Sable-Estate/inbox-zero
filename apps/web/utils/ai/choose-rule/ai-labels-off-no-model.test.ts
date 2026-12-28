import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import { runRules } from "@/utils/ai/choose-rule/run-rules";
import { isColdEmail } from "@/utils/cold-email/is-cold-email";
import { handleOutboundReply } from "@/utils/reply-tracker/outbound";
import { getDecisionModelConfig } from "@/utils/decision-model/decision-model";
import { createGenerateObject, createGenerateText } from "@/utils/llms";
import {
  getAction,
  getEmail,
  getEmailAccount,
  getMockMessage,
  createTestLogger,
} from "@/__tests__/helpers";
import { ActionType, SystemType } from "@/generated/prisma/enums";
import { CONVERSATION_TRACKING_META_RULE_ID } from "@/utils/reply-tracker/conversation-status-config";
import type { RuleWithActions } from "@/utils/types";

// Only the model layer is replaced, and every call is counted, because some
// callers swallow errors and a thrown error alone would not show a call.
const modelCalls = vi.hoisted(() => ({ count: 0 }));

vi.mock("@/utils/prisma");
vi.mock("@/utils/llms", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/utils/llms")>();
  const counted = () => {
    modelCalls.count++;
    return Promise.reject(new Error("model must not run"));
  };
  return {
    ...original,
    createGenerateObject: vi.fn(() => counted),
    createGenerateText: vi.fn(() => counted),
  };
});
vi.mock("@/utils/decision-model/decision-model", () => ({
  getDecisionModelConfig: vi.fn().mockImplementation(async () => {
    modelCalls.count++;
    return null;
  }),
}));
vi.mock("@/utils/redis/outbound-thread-status", () => ({
  acquireOutboundThreadStatusLock: vi.fn().mockResolvedValue("token"),
  clearOutboundThreadStatusLock: vi.fn().mockResolvedValue(true),
  markOutboundThreadStatusProcessed: vi.fn().mockResolvedValue(true),
}));
vi.mock("@/utils/reply-tracker/label-helpers", () => ({
  removeConflictingThreadStatusLabels: vi.fn().mockResolvedValue(true),
  applyThreadStatusLabel: vi.fn(),
}));

const logger = createTestLogger();
const emailAccount = {
  ...getEmailAccount({ aiLabelsEnabled: false }),
  draftReplyConfidence: "ALL_EMAILS" as const,
};

function rule(overrides: Partial<RuleWithActions>): RuleWithActions {
  return {
    id: "rule",
    name: "Rule",
    instructions: null,
    enabled: true,
    emailAccountId: "email-account-id",
    createdAt: new Date(),
    updatedAt: new Date(),
    actions: [],
    runOnThreads: true,
    from: null,
    to: null,
    subject: null,
    body: null,
    groupId: null,
    conditionalOperator: "AND",
    systemType: null,
    automate: true,
    promptText: null,
    categoryFilterType: null,
    ...overrides,
  } as RuleWithActions;
}

function provider(overrides: Record<string, unknown> = {}) {
  return {
    isReplyInThread: () => false,
    getThreadMessages: vi.fn().mockResolvedValue([]),
    getMessagesFromSender: vi.fn().mockResolvedValue({ messages: [] }),
    getLabels: vi.fn().mockResolvedValue([]),
    hasPreviousCommunicationsWithSenderOrDomain: vi
      .fn()
      .mockResolvedValue(false),
    ...overrides,
  } as never;
}

describe("AI labels off: no model is asked", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    modelCalls.count = 0;
    prisma.executedRule.create.mockResolvedValue({
      id: "executed",
      actionItems: [],
    } as never);
    prisma.executedRule.findFirst.mockResolvedValue(null);
    prisma.rule.findFirst.mockResolvedValue(null);
    prisma.rule.findMany.mockResolvedValue([]);
    prisma.group.findMany.mockResolvedValue([]);
  });

  it("incoming mail: a rule with written instructions and the conversation meta rule", async () => {
    const results = await runRules({
      provider: provider(),
      message: getMockMessage({ id: "m1", threadId: "t1" }),
      rules: [
        rule({ id: "ai", instructions: "Newsletters" }),
        rule({ id: CONVERSATION_TRACKING_META_RULE_ID, instructions: "x" }),
        rule({ id: "to-reply", systemType: SystemType.TO_REPLY }),
      ],
      emailAccount,
      isTest: false,
      modelType: "default",
      logger,
    });

    expect(modelCalls.count).toBe(0);
    expect(createGenerateObject).not.toHaveBeenCalled();
    expect(createGenerateText).not.toHaveBeenCalled();
    expect(results[0].status).toBe("SKIPPED");
  });

  it("a variable in a label name does not reach the model", async () => {
    const fixed = rule({
      id: "fixed",
      from: "news@example.com",
      actions: [
        getAction({ type: ActionType.LABEL, label: "Team {{name}}" }),
        getAction({ type: ActionType.ARCHIVE }),
      ],
    });

    const results = await runRules({
      provider: provider(),
      message: getMockMessage({
        id: "m1",
        threadId: "t1",
        from: "news@example.com",
      }),
      rules: [fixed],
      emailAccount,
      isTest: false,
      modelType: "default",
      logger,
    });

    expect(modelCalls.count).toBe(0);
    expect(results[0].status).toBe("SKIPPED");
  });

  it("a cold-mail candidate: only the guards run", async () => {
    const result = await isColdEmail({
      email: {
        ...getEmail({ from: "pitch@example.net" }),
        id: "m1",
        date: new Date(),
      } as never,
      emailAccount,
      provider: provider(),
      coldEmailRule: { instructions: null, groupId: null },
      modelType: "default",
      logger,
    });

    expect(result).toMatchObject({
      isColdEmail: false,
      reason: "ai-labels-off",
    });
    expect(modelCalls.count).toBe(0);
    expect(getDecisionModelConfig).not.toHaveBeenCalled();
  });

  it("sent mail, with or without a thread that has an earlier state", async () => {
    prisma.rule.findMany.mockResolvedValue([
      { systemType: SystemType.TO_REPLY },
      { systemType: SystemType.AWAITING_REPLY },
    ] as never);
    prisma.threadTracker.findMany.mockResolvedValue([{ id: "t" }] as never);

    await handleOutboundReply({
      emailAccount,
      message: getMockMessage({ id: "sent", threadId: "t1" }),
      provider: provider(),
      logger,
    });

    expect(modelCalls.count).toBe(0);
    expect(createGenerateObject).not.toHaveBeenCalled();
  });
});
