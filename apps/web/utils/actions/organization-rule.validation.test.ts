import { beforeEach, describe, expect, it, vi } from "vitest";
import { ActionType } from "@/generated/prisma/enums";
import {
  ORGANIZATION_RULE_ACTION_TYPES,
  ORGANIZATION_RULE_BLOCKED_ACTION_MESSAGE,
} from "@/utils/organizations/rule-action-types";
import {
  createOrganizationRuleBody,
  updateOrganizationRuleBody,
} from "./organization-rule.validation";

const { mockEnv } = vi.hoisted(() => ({
  mockEnv: {
    autoDraftDisabled: false,
    emailSendEnabled: true,
    webhookActionEnabled: true,
    deleteEmailActionEnabled: true,
  },
}));

vi.mock("@/env", () => ({
  env: {
    get NEXT_PUBLIC_AUTO_DRAFT_DISABLED() {
      return mockEnv.autoDraftDisabled;
    },
    get NEXT_PUBLIC_EMAIL_SEND_ENABLED() {
      return mockEnv.emailSendEnabled;
    },
    get NEXT_PUBLIC_WEBHOOK_ACTION_ENABLED() {
      return mockEnv.webhookActionEnabled;
    },
    get NEXT_PUBLIC_DELETE_EMAIL_ACTION_ENABLED() {
      return mockEnv.deleteEmailActionEnabled;
    },
  },
}));

describe("createOrganizationRuleBody", () => {
  beforeEach(() => {
    mockEnv.autoDraftDisabled = false;
    mockEnv.emailSendEnabled = true;
    mockEnv.webhookActionEnabled = true;
    mockEnv.deleteEmailActionEnabled = true;
  });

  it("rejects draft actions when auto-drafting is disabled", () => {
    mockEnv.autoDraftDisabled = true;

    const result = createOrganizationRuleBody.safeParse(
      organizationRuleWithAction({ type: ActionType.DRAFT_EMAIL }),
    );

    expect(result.success).toBe(false);
  });

  it.each([
    ActionType.REPLY,
    ActionType.FORWARD,
    ActionType.SEND_EMAIL,
    ActionType.CALL_WEBHOOK,
  ])("rejects a %s action on a team rule", (type) => {
    mockEnv.emailSendEnabled = true;
    mockEnv.webhookActionEnabled = true;

    const result = createOrganizationRuleBody.safeParse(
      organizationRuleWithAction({
        type,
        to: "recipient@example.com",
        url: "https://example.com/webhook",
      }),
    );

    expect(result.success).toBe(false);
  });

  it("rejects send actions when email sending is disabled", () => {
    mockEnv.emailSendEnabled = false;

    const result = createOrganizationRuleBody.safeParse(
      organizationRuleWithAction({
        type: ActionType.SEND_EMAIL,
        to: "recipient@example.com",
      }),
    );

    expect(result.success).toBe(false);
  });

  it("rejects webhook actions when webhooks are disabled", () => {
    mockEnv.webhookActionEnabled = false;

    const result = createOrganizationRuleBody.safeParse(
      organizationRuleWithAction({
        type: ActionType.CALL_WEBHOOK,
        url: "https://example.com/webhook",
      }),
    );

    expect(result.success).toBe(false);
  });

  it("requires delete actions to be explicitly enabled", () => {
    mockEnv.deleteEmailActionEnabled = false;

    const result = createOrganizationRuleBody.safeParse(
      organizationRuleWithAction({ type: ActionType.DELETE }),
    );

    expect(result.success).toBe(false);
  });

  it("preserves persisted disabled actions on update", () => {
    mockEnv.autoDraftDisabled = true;

    const result = updateOrganizationRuleBody.safeParse({
      ...organizationRuleWithAction({
        id: "organization-action-1",
        type: ActionType.DRAFT_EMAIL,
      }),
      organizationRuleId: "organization-rule-1",
    });

    expect(result.success).toBe(true);
  });

  it("does not let persisted action ids bypass create restrictions", () => {
    mockEnv.autoDraftDisabled = true;

    const result = createOrganizationRuleBody.safeParse(
      organizationRuleWithAction({
        id: "organization-action-1",
        type: ActionType.DRAFT_EMAIL,
      }),
    );

    expect(result.success).toBe(false);
  });

  it("accepts enabled actions", () => {
    const result = createOrganizationRuleBody.safeParse(
      organizationRuleWithAction({ type: ActionType.DRAFT_EMAIL }),
    );

    expect(result.success).toBe(true);
  });

  it.each(
    Object.values(ActionType),
  )("accepts %s on a team rule exactly when the allow list names it", (type) => {
    const result = createOrganizationRuleBody.safeParse(
      organizationRuleWithAction({
        type,
        label: "Team",
        folderName: "Archive",
      }),
    );

    expect(result.success).toBe(
      (ORGANIZATION_RULE_ACTION_TYPES as readonly ActionType[]).includes(type),
    );
  });

  it.each(
    Object.values(ActionType).filter(
      (type) =>
        !(ORGANIZATION_RULE_ACTION_TYPES as readonly ActionType[]).includes(
          type,
        ),
    ),
  )("refuses %s with the plain team-rule message", (type) => {
    const result = createOrganizationRuleBody.safeParse(
      organizationRuleWithAction({ type }),
    );

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(
        result.error.issues.some(
          (issue) => issue.message === ORGANIZATION_RULE_BLOCKED_ACTION_MESSAGE,
        ),
      ).toBe(true);
    }
  });

  it("refuses a persisted disallowed action on update with the plain message", () => {
    const result = updateOrganizationRuleBody.safeParse({
      ...organizationRuleWithAction({
        id: "organization-action-1",
        type: ActionType.NOTIFY_SENDER,
      }),
      organizationRuleId: "organization-rule-1",
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(
        result.error.issues.some(
          (issue) => issue.message === ORGANIZATION_RULE_BLOCKED_ACTION_MESSAGE,
        ),
      ).toBe(true);
    }
  });
});

function organizationRuleWithAction(action: {
  id?: string;
  type: ActionType;
  to?: string;
  url?: string;
  label?: string;
  folderName?: string;
}) {
  return {
    organizationId: "organization-1",
    name: "Rule",
    instructions: "Handle matching messages",
    actions: [action],
  };
}
