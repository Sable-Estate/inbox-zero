import { beforeEach, describe, expect, it, vi } from "vitest";
import { ActionType } from "@/generated/prisma/enums";
import {
  getAvailableOrganizationRuleActionTypes,
  isOrganizationRuleActionTypeAllowed,
  isOrganizationRuleActionTypeAvailable,
  ORGANIZATION_RULE_ACTION_TYPES,
} from "./rule-action-types";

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

describe("getAvailableOrganizationRuleActionTypes", () => {
  beforeEach(() => {
    mockEnv.autoDraftDisabled = false;
    mockEnv.emailSendEnabled = true;
    mockEnv.webhookActionEnabled = true;
    mockEnv.deleteEmailActionEnabled = true;
  });

  it("excludes drafting when auto-drafting is disabled", () => {
    mockEnv.autoDraftDisabled = true;

    expect(getAvailableOrganizationRuleActionTypes()).not.toContain(
      ActionType.DRAFT_EMAIL,
    );
  });

  it("preserves a persisted disabled action for editing", () => {
    mockEnv.autoDraftDisabled = true;

    expect(
      getAvailableOrganizationRuleActionTypes(ActionType.DRAFT_EMAIL),
    ).toContain(ActionType.DRAFT_EMAIL);
  });

  it("never offers reply, forward, send or webhook actions, even for a persisted one", () => {
    for (const type of [
      ActionType.REPLY,
      ActionType.FORWARD,
      ActionType.SEND_EMAIL,
      ActionType.CALL_WEBHOOK,
    ]) {
      expect(getAvailableOrganizationRuleActionTypes()).not.toContain(type);
      expect(getAvailableOrganizationRuleActionTypes(type)).not.toContain(type);
    }
  });

  it("excludes other deployment-disabled actions", () => {
    mockEnv.deleteEmailActionEnabled = false;

    expect(getAvailableOrganizationRuleActionTypes()).not.toContain(
      ActionType.DELETE,
    );
  });
});

describe("isOrganizationRuleActionTypeAllowed", () => {
  it.each(
    Object.values(ActionType),
  )("allows %s exactly when the allow list names it", (type) => {
    expect(isOrganizationRuleActionTypeAllowed(type)).toBe(
      (ORGANIZATION_RULE_ACTION_TYPES as readonly ActionType[]).includes(type),
    );
  });
});

describe("isOrganizationRuleActionTypeAvailable", () => {
  beforeEach(() => {
    mockEnv.autoDraftDisabled = false;
    mockEnv.emailSendEnabled = true;
    mockEnv.webhookActionEnabled = true;
    mockEnv.deleteEmailActionEnabled = true;
  });

  it.each(
    Object.values(ActionType),
  )("answers for %s with the allow list first, deployment switches on", (type) => {
    expect(isOrganizationRuleActionTypeAvailable(type)).toBe(
      (ORGANIZATION_RULE_ACTION_TYPES as readonly ActionType[]).includes(type),
    );
  });
});
