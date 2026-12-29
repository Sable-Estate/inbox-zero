// @vitest-environment jsdom

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConnectedAppsSection } from "./ConnectedAppsSection";

const state = vi.hoisted(() => ({
  chatReadEnabled: false,
  channels: {
    channels: [] as { id: string; provider: string; isConnected: boolean }[],
    availableProviders: [] as string[],
  },
}));

vi.mock("@/hooks/useFeatureFlags", () => ({
  useChatReadEnabled: () => state.chatReadEnabled,
  useTeamsEnabled: () => false,
}));
vi.mock("@/hooks/useMessagingChannels", () => ({
  useMessagingChannels: () => ({
    data: state.channels,
    isLoading: false,
    error: undefined,
    mutate: vi.fn(),
  }),
}));
vi.mock("swr", () => ({
  default: () => ({ data: undefined, mutate: vi.fn() }),
}));
vi.mock("next/navigation", () => ({
  usePathname: () => "/",
  useRouter: () => ({ replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("@/components/SlackNotificationTargetSelect", () => ({
  SlackNotificationTargetSelect: () => null,
}));
vi.mock("@/utils/actions/chat-read", () => ({
  disconnectChatReadAction: vi.fn(),
  syncChatReadAction: vi.fn(),
}));
vi.mock("@/utils/actions/messaging-channels", () => ({
  createMessagingLinkCodeAction: vi.fn(),
  disconnectChannelAction: vi.fn(),
  linkSlackWorkspaceAction: vi.fn(),
}));
vi.mock("@/utils/actions/email-account-cookie", () => ({}));
vi.mock("@/utils/fetch", () => ({ fetchWithAccount: vi.fn() }));
vi.mock("@/utils/error", () => ({
  captureException: vi.fn(),
  getActionErrorMessage: vi.fn(),
}));
vi.mock("@/utils/redirect", () => ({ redirectToSafeUrl: vi.fn() }));
vi.mock("next-safe-action/hooks", () => ({
  useAction: () => ({ execute: vi.fn(), status: "idle" }),
}));
vi.mock("@lingui/react/macro", () => ({
  Trans: ({ children }: { children: unknown }) => children,
  useLingui: () => ({ t: (s: TemplateStringsArray) => s.join(""), i18n: {} }),
}));

describe("ConnectedAppsSection", () => {
  afterEach(() => {
    cleanup();
    state.chatReadEnabled = false;
    state.channels = { channels: [], availableProviders: [] };
  });

  it("still lists other integrations when chat reading is off", () => {
    state.channels = {
      channels: [{ id: "c1", provider: "TELEGRAM", isConnected: true }],
      availableProviders: ["SLACK"],
    };
    render(<ConnectedAppsSection emailAccountId="account-1" />);

    expect(screen.getByText("Connected Apps")).toBeTruthy();
    expect(screen.getByText("Telegram")).toBeTruthy();
    expect(screen.getByText("Connect Slack")).toBeTruthy();
  });

  it("renders nothing when chat reading is off and nothing is available or connected", () => {
    const { container } = render(
      <ConnectedAppsSection emailAccountId="account-1" />,
    );
    expect(container.textContent).toBe("");
  });
});
