// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  env: {
    NEXT_PUBLIC_WEBHOOK_ACTION_ENABLED: true as boolean | undefined,
    NEXT_PUBLIC_EXTERNAL_API_ENABLED: true as boolean | undefined,
    NEXT_PUBLIC_AI_MODEL_SETTINGS_DISABLED: false as boolean | undefined,
  },
  integrations: true as boolean | undefined,
  tier: "PLUS_MONTHLY" as string | null,
  user: { isDecisionModelAvailable: false },
}));

vi.mock("@/env", () => ({ env: state.env }));
vi.mock("@/hooks/useFeatureFlags", () => ({
  useIntegrationsEnabled: () => state.integrations,
}));
vi.mock("@/hooks/usePremium", () => ({
  usePremium: () => ({ tier: state.tier }),
}));
vi.mock("@/hooks/useUser", () => ({ useUser: () => ({ data: state.user }) }));
vi.mock("@lingui/react/macro", () => ({
  Trans: ({ children }: { children: unknown }) => children,
}));
vi.mock("@/app/(app)/[emailAccountId]/settings/WebhookSection", () => ({
  WebhookSection: () => <p>Webhook section</p>,
}));
vi.mock("@/app/(app)/[emailAccountId]/settings/ApiKeysSection", () => ({
  ApiKeysSection: () => <p>API access section</p>,
}));
vi.mock("@/app/(app)/[emailAccountId]/settings/ModelSection", () => ({
  ModelSection: () => <p>AI provider section</p>,
}));
vi.mock("@/app/(app)/[emailAccountId]/settings/DecisionModelSection", () => ({
  DecisionModelSection: () => <p>Decision model section</p>,
}));
vi.mock(
  "@/app/(app)/[emailAccountId]/integrations/AddCustomMcpServerDialog",
  () => ({
    AddCustomMcpServerDialog: () => (
      <button type="button">Add custom server</button>
    ),
  }),
);

import { DeveloperSettings } from "./DeveloperSettings";

describe("settings: For developers", () => {
  beforeEach(() => {
    state.env.NEXT_PUBLIC_WEBHOOK_ACTION_ENABLED = true;
    state.env.NEXT_PUBLIC_EXTERNAL_API_ENABLED = true;
    state.env.NEXT_PUBLIC_AI_MODEL_SETTINGS_DISABLED = false;
    state.integrations = true;
    state.tier = "PLUS_MONTHLY";
    state.user = { isDecisionModelAvailable: false };
  });
  afterEach(cleanup);

  it("is closed at first, and opens with webhook, API access, the AI provider and Add custom server together", () => {
    render(<DeveloperSettings />);
    const heading = screen.getByRole("button", { name: "For developers" });
    expect(heading.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText("Webhook section")).toBeNull();

    fireEvent.click(heading);
    expect(heading.getAttribute("aria-expanded")).toBe("true");
    for (const text of [
      "Webhook section",
      "API access section",
      "AI provider section",
    ]) {
      expect(screen.getByText(text)).toBeTruthy();
    }
    expect(
      screen.getByRole("button", { name: "Add custom server" }),
    ).toBeTruthy();
    expect(screen.queryByText("Decision model section")).toBeNull();
  });

  it("offers Add custom server only to a plan that can use it", () => {
    state.tier = null;
    render(<DeveloperSettings />);
    fireEvent.click(screen.getByRole("button", { name: "For developers" }));
    expect(
      screen.queryByRole("button", { name: "Add custom server" }),
    ).toBeNull();
    expect(screen.getByText("Webhook section")).toBeTruthy();
  });

  it("keeps each switch: what the server turns off stays off, and the decision model stays where it was offered", () => {
    state.env.NEXT_PUBLIC_WEBHOOK_ACTION_ENABLED = false;
    state.env.NEXT_PUBLIC_EXTERNAL_API_ENABLED = false;
    state.env.NEXT_PUBLIC_AI_MODEL_SETTINGS_DISABLED = true;
    state.integrations = false;
    const { container } = render(<DeveloperSettings />);
    expect(container.textContent).toBe("");

    cleanup();
    state.env.NEXT_PUBLIC_AI_MODEL_SETTINGS_DISABLED = false;
    state.user = { isDecisionModelAvailable: true };
    render(<DeveloperSettings />);
    fireEvent.click(screen.getByRole("button", { name: "For developers" }));
    expect(screen.getByText("Decision model section")).toBeTruthy();
    expect(screen.queryByText("Webhook section")).toBeNull();
    expect(screen.queryByText("API access section")).toBeNull();
  });
});
