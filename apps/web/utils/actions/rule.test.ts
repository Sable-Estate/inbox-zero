import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  ActionType,
  LogicalOperator,
  SystemType,
} from "@/generated/prisma/enums";
import { trackRuleEvent } from "@/utils/analytics/rule-events.server";
import { ConditionType } from "@/utils/config";

const {
  createEmailProviderMock,
  createRuleHistoryMock,
  setRuleEnabledMock,
  validateUserAndAiAccessMock,
} = vi.hoisted(() => ({
  createEmailProviderMock: vi.fn(),
  createRuleHistoryMock: vi.fn(),
  setRuleEnabledMock: vi.fn(),
  validateUserAndAiAccessMock: vi.fn(),
}));

vi.mock("@/utils/rule/rule", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/utils/rule/rule")>();
  return {
    ...actual,
    setRuleEnabled: setRuleEnabledMock,
  };
});

vi.mock("@/utils/analytics/rule-events.server", () => ({
  RULE_ANALYTICS_EVENTS: { allRulesToggled: "All rules toggled" },
  trackRuleEvent: vi.fn(),
}));

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/utils/prisma");
vi.mock("@/utils/scheduled-actions/cancel-inactive-rule-actions", () => ({
  writeAndCancelInactiveRuleActions: vi.fn(({ write }) => Promise.all(write)),
}));
vi.mock("@/utils/email/provider", () => ({
  createEmailProvider: createEmailProviderMock,
}));
vi.mock("@/utils/rule/rule-history", () => ({
  createRuleHistory: createRuleHistoryMock,
}));
vi.mock("@/utils/user/validate", () => ({
  validateUserAndAiAccess: validateUserAndAiAccessMock,
}));
vi.mock("@/utils/auth", () => ({
  auth: vi.fn(async () => ({ user: { id: "u1", email: "owner@example.com" } })),
}));

import prisma from "@/utils/__mocks__/prisma";
import { createEmailProvider } from "@/utils/email/provider";
import {
  createRulesOnboardingAction,
  deleteRuleAction,
  enableAiLabelsAction,
  enableDraftRepliesAction,
  importRulesAction,
  toggleRuleAction,
  toggleAllRulesAction,
  updateRuleAction,
} from "@/utils/actions/rule";
import { RULE_MANAGED_BY_ORGANIZATION_ERROR } from "@/utils/organizations/rules";
import { SafeError } from "@/utils/error";

describe("enableDraftRepliesAction", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(createEmailProvider).mockResolvedValue({} as any);
  });

  it("re-enables the existing to-reply rule before adding draft actions", async () => {
    (
      prisma.emailAccount.findUnique as ReturnType<typeof vi.fn>
    ).mockResolvedValue({
      email: "owner@example.com",
      account: { userId: "u1", provider: "google" },
    });

    prisma.rule.findUnique.mockResolvedValue({
      id: "rule-1",
      enabled: false,
      systemType: SystemType.TO_REPLY,
      actions: [],
    } as never);

    setRuleEnabledMock.mockResolvedValue({
      id: "rule-1",
      enabled: true,
      actions: [],
    });

    await enableDraftRepliesAction("ea_1" as never, { enable: true } as never);

    expect(setRuleEnabledMock).toHaveBeenCalledWith({
      ruleId: "rule-1",
      emailAccountId: "ea_1",
      enabled: true,
    });
    expect(prisma.action.create).toHaveBeenCalledWith({
      data: {
        emailAccountId: "ea_1",
        messagingChannelEmailAccountId: null,
        ruleId: "rule-1",
        type: ActionType.DRAFT_EMAIL,
      },
    });
  });

  it("keeps the to-reply rule labelling when draft replies are turned off", async () => {
    (
      prisma.emailAccount.findUnique as ReturnType<typeof vi.fn>
    ).mockResolvedValue({
      email: "owner@example.com",
      account: { userId: "u1", provider: "google" },
    });

    prisma.rule.findUnique.mockResolvedValue({
      id: "rule-1",
      enabled: true,
      systemType: SystemType.TO_REPLY,
      actions: [{ type: ActionType.LABEL }, { type: ActionType.DRAFT_EMAIL }],
    } as never);

    await enableDraftRepliesAction("ea_1" as never, { enable: false } as never);

    expect(setRuleEnabledMock).not.toHaveBeenCalled();
    expect(prisma.action.deleteMany).toHaveBeenCalledWith({
      where: {
        rule: { emailAccountId: "ea_1", systemType: SystemType.TO_REPLY },
        type: ActionType.DRAFT_EMAIL,
      },
    });
  });

  it("turns off follow-up drafting when draft replies are turned off", async () => {
    (
      prisma.emailAccount.findUnique as ReturnType<typeof vi.fn>
    ).mockResolvedValue({
      email: "owner@example.com",
      account: { userId: "u1", provider: "google" },
    });

    await enableDraftRepliesAction("ea_1" as never, { enable: false } as never);

    expect(prisma.emailAccount.update).toHaveBeenCalledWith({
      where: { id: "ea_1" },
      data: { followUpAutoDraftEnabled: false },
    });
  });
});

describe("enableAiLabelsAction", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (
      prisma.emailAccount.findUnique as ReturnType<typeof vi.fn>
    ).mockResolvedValue({
      email: "owner@example.com",
      account: { userId: "u1", provider: "google" },
    });
  });

  it("refuses the change without AI access", async () => {
    validateUserAndAiAccessMock.mockRejectedValue(
      new SafeError("Please upgrade for AI access", 403),
    );

    const result = await enableAiLabelsAction("ea_1", { enable: true });

    expect(result?.serverError).toBe("Please upgrade for AI access");
    expect(prisma.emailAccount.update).not.toHaveBeenCalled();
  });

  it("stores the switch for the signed-in mailbox with AI access", async () => {
    validateUserAndAiAccessMock.mockResolvedValue({});

    await enableAiLabelsAction("ea_1", { enable: false });

    expect(validateUserAndAiAccessMock).toHaveBeenCalledWith({
      emailAccountId: "ea_1",
    });
    expect(prisma.emailAccount.update).toHaveBeenCalledWith({
      where: { id: "ea_1" },
      data: { aiLabelsEnabled: false },
    });
  });
});

describe("deleteRuleAction", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(createEmailProvider).mockResolvedValue({} as any);
  });

  it("rejects deleting default rules", async () => {
    (
      prisma.emailAccount.findUnique as ReturnType<typeof vi.fn>
    ).mockResolvedValue({
      email: "owner@example.com",
      account: { userId: "u1", provider: "google" },
    });

    prisma.rule.findUnique.mockResolvedValue({
      id: "rule-1",
      emailAccountId: "ea_1",
      systemType: SystemType.NEWSLETTER,
      groupId: null,
    } as never);

    const result = await deleteRuleAction(
      "ea_1" as never,
      {
        id: "rule-1",
      } as never,
    );

    expect(result?.serverError).toBe(
      "Default rules cannot be deleted. Disable them instead.",
    );
    expect(prisma.rule.delete).not.toHaveBeenCalled();
    expect(prisma.group.deleteMany).not.toHaveBeenCalled();
  });
});

it.each([
  { label: "an unchanged definition", changes: {}, keepPatterns: true },
  {
    label: "changed conditions",
    changes: { instructions: "Archive travel updates" },
    keepPatterns: false,
  },
  {
    label: "a new forwarding action",
    changes: {
      actions: [{ type: ActionType.FORWARD, to: "recipient@example.com" }],
    },
    keepPatterns: false,
  },
])("handles learned patterns when importing $label", async ({
  changes,
  keepPatterns,
}) => {
  vi.clearAllMocks();
  prisma.emailAccount.findUnique.mockResolvedValue({
    email: "owner@example.com",
    account: { userId: "u1", provider: "google" },
  } as never);
  const existingRule = {
    id: "rule-1",
    name: "Archive updates",
    systemType: null,
    instructions: "Archive routine updates",
    runOnThreads: false,
    conditionalOperator: LogicalOperator.AND,
    groupId: "learned-patterns-1",
    actions: [{ type: ActionType.ARCHIVE }],
    updatedAt: new Date(),
  };
  prisma.rule.findMany.mockResolvedValue([existingRule] as never);
  prisma.rule.findUnique.mockResolvedValue(existingRule as never);
  prisma.rule.update.mockImplementation(
    async ({ data }) =>
      ({
        ...existingRule,
        ...data,
        groupId:
          data.groupId === undefined ? existingRule.groupId : data.groupId,
      }) as never,
  );

  const result = await importRulesAction(
    "ea_1" as never,
    {
      rules: [
        {
          name: "Archive updates",
          instructions: "Archive routine updates",
          actions: [{ type: ActionType.ARCHIVE }],
          ...changes,
        },
      ],
    } as never,
  );

  expect(result?.data).toMatchObject({ updatedCount: 1, skippedCount: 0 });
  if (keepPatterns) {
    expect(prisma.group.deleteMany).not.toHaveBeenCalled();
    expect(prisma.rule.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: "rule-1",
          emailAccountId: "ea_1",
          updatedAt: existingRule.updatedAt,
        },
        data: expect.objectContaining({ groupId: undefined }),
      }),
    );
  } else {
    expect(prisma.group.deleteMany).toHaveBeenCalledWith({
      where: { id: "learned-patterns-1", emailAccountId: "ea_1" },
    });
  }
});

describe("updateRuleAction", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(createEmailProvider).mockResolvedValue({} as any);
    prisma.rule.findMany.mockResolvedValue([]);
  });

  it("scopes the rule update to the bound email account", async () => {
    (
      prisma.emailAccount.findUnique as ReturnType<typeof vi.fn>
    ).mockResolvedValue({
      email: "owner@example.com",
      account: { userId: "u1", provider: "google" },
    });

    prisma.rule.update.mockResolvedValue({
      id: "victim-rule",
      actions: [],
      group: null,
    } as never);

    const result = await updateRuleAction(
      "attacker-account" as never,
      {
        id: "victim-rule",
        name: "Updated rule",
        instructions: null,
        groupId: null,
        runOnThreads: true,
        digest: false,
        actions: [
          {
            type: ActionType.ARCHIVE,
            messagingChannelId: null,
            labelId: null,
            subject: null,
            content: null,
            to: null,
            cc: null,
            bcc: null,
            url: null,
            folderName: null,
            folderId: null,
            delayInMinutes: null,
          },
        ],
        conditions: [
          {
            type: ConditionType.STATIC,
            instructions: null,
            to: null,
            from: "sender@example.com",
            subject: null,
            body: null,
          },
        ],
        conditionalOperator: "AND",
        systemType: null,
      } as never,
    );

    expect(result?.serverError).toBeUndefined();
    expect(prisma.rule.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: "victim-rule",
          emailAccountId: "attacker-account",
        },
      }),
    );
  });

  it("rejects updating an org-managed rule copy", async () => {
    (
      prisma.emailAccount.findUnique as ReturnType<typeof vi.fn>
    ).mockResolvedValue({
      email: "owner@example.com",
      account: { userId: "u1", provider: "google" },
    });

    prisma.rule.findUnique.mockResolvedValue({
      organizationRuleId: "org-rule-1",
    } as never);

    const result = await updateRuleAction(
      "ea_1" as never,
      {
        id: "managed-rule",
        name: "Updated rule",
        instructions: null,
        groupId: null,
        runOnThreads: true,
        digest: false,
        actions: [
          {
            type: ActionType.ARCHIVE,
            messagingChannelId: null,
            labelId: null,
            subject: null,
            content: null,
            to: null,
            cc: null,
            bcc: null,
            url: null,
            folderName: null,
            folderId: null,
            delayInMinutes: null,
          },
        ],
        conditions: [
          {
            type: ConditionType.STATIC,
            instructions: null,
            to: null,
            from: "sender@example.com",
            subject: null,
            body: null,
          },
        ],
        conditionalOperator: "AND",
        systemType: null,
      } as never,
    );

    expect(result?.serverError).toBe(RULE_MANAGED_BY_ORGANIZATION_ERROR);
    expect(prisma.rule.update).not.toHaveBeenCalled();
  });
});

describe("toggleRuleAction", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(createEmailProvider).mockResolvedValue({} as any);
  });

  it("rejects toggling an org-managed rule copy via the personal path", async () => {
    (
      prisma.emailAccount.findUnique as ReturnType<typeof vi.fn>
    ).mockResolvedValue({
      email: "owner@example.com",
      account: { userId: "u1", provider: "google" },
    });

    prisma.rule.findUnique.mockResolvedValue({
      organizationRuleId: "org-rule-1",
    } as never);

    const result = await toggleRuleAction(
      "ea_1" as never,
      { ruleId: "managed-rule", enabled: true } as never,
    );

    expect(result?.serverError).toBe(RULE_MANAGED_BY_ORGANIZATION_ERROR);
    expect(setRuleEnabledMock).not.toHaveBeenCalled();
  });
});

describe("createRulesOnboardingAction", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("fails the action without unhandled rejections when the provider cannot be created", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);

    (
      prisma.emailAccount.findUnique as ReturnType<typeof vi.fn>
    ).mockResolvedValue({
      id: "ea_1",
      email: "owner@example.com",
      account: { userId: "u1", provider: "google" },
    });
    vi.mocked(createEmailProvider).mockRejectedValue(
      new SafeError("No refresh token"),
    );

    try {
      const result = await createRulesOnboardingAction(
        "ea_1" as never,
        [
          {
            key: SystemType.TO_REPLY,
            name: "To Reply",
            description: "",
            action: "label",
          },
          {
            key: null,
            name: "Custom",
            description: "",
            action: "label",
          },
        ] as never,
      );
      await new Promise((resolve) => setImmediate(resolve));

      expect(result?.serverError).toBeDefined();
      expect(unhandled).toEqual([]);
      expect(createEmailProvider).toHaveBeenCalledTimes(1);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});

describe("createRulesOnboardingAction start mark", () => {
  it("marks the mailbox as settled even when no category is chosen", async () => {
    vi.clearAllMocks();
    (
      prisma.emailAccount.findUnique as ReturnType<typeof vi.fn>
    ).mockResolvedValue({
      id: "ea_1",
      email: "owner@example.com",
      account: { userId: "u1", provider: "google" },
    });
    vi.mocked(createEmailProvider).mockResolvedValue({} as any);
    prisma.rule.findUnique.mockResolvedValue(null);

    await createRulesOnboardingAction(
      "ea_1" as never,
      [
        {
          key: SystemType.TO_REPLY,
          name: "To Reply",
          description: "",
          action: "none",
        },
      ] as never,
    );

    expect(prisma.emailAccount.updateMany).toHaveBeenCalledWith({
      where: { id: "ea_1" },
      data: { startRulesAt: expect.any(Date) },
    });
  });
});

describe("toggleAllRulesAction analytics", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    createEmailProviderMock.mockResolvedValue({});
    prisma.emailAccount.findUnique.mockResolvedValue({
      email: "owner@example.com",
      account: { userId: "u1", provider: "google" },
    } as never);
  });

  it.each([
    true,
    false,
  ])("does not report a failed bulk toggle to %s", async (enabled) => {
    prisma.rule.updateMany.mockRejectedValue(new Error("Update failed"));

    const result = await toggleAllRulesAction("ea_1", { enabled });

    expect(result?.serverError).toBeDefined();
    expect(trackRuleEvent).not.toHaveBeenCalled();
  });

  it.each([
    true,
    false,
  ])("reports one successful bulk toggle to %s", async (enabled) => {
    prisma.rule.updateMany.mockResolvedValue({ count: 2 });
    prisma.$transaction.mockResolvedValue([]);

    const result = await toggleAllRulesAction("ea_1", { enabled });

    expect(result?.data).toEqual({ success: true });
    expect(trackRuleEvent).toHaveBeenCalledExactlyOnceWith({
      emailAccountId: "ea_1",
      event: "All rules toggled",
      properties: { enabled },
    });
  });
});
