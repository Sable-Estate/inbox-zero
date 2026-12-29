/** @vitest-environment jsdom */

import { renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { useCommandPaletteCommands } from "./useCommandPaletteCommands";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock("@/hooks/useSettingsDialog", () => ({
  useSettingsDialog: () => ({ openSettings: vi.fn() }),
}));
vi.mock("@/providers/EmailAccountProvider", () => ({
  useAccount: () => ({ emailAccountId: "account-1", provider: "google" }),
}));
vi.mock("@/hooks/useRules", () => ({
  useRules: () => ({ data: [], isLoading: false }),
}));
vi.mock("@/hooks/useFeatureFlags", () => ({
  useCleanerEnabled: () => false,
  useIntegrationsEnabled: () => false,
  useMeetingBriefsEnabled: () => false,
}));
vi.mock("@/app/(app)/[emailAccountId]/mail/mail-nav", () => ({
  MAILBOX_ITEMS: [],
  getMailNavPath: () => "/mail",
}));

describe("useCommandPaletteCommands", () => {
  it.each([
    "Premium",
    "Refer a Friend",
    "Help Center",
    "Install extension",
  ])("does not offer %s in the command bar", (name) => {
    const { result } = renderHook(() => useCommandPaletteCommands());
    expect(
      result.current.commands.map((command) => command.label),
    ).not.toContain(name);
  });

  it("offers Go to Today, to the Today page of the open mailbox", () => {
    const { result } = renderHook(() => useCommandPaletteCommands());
    const command = result.current.commands.find(
      (item) => item.label === "Go to Today",
    );
    expect(command?.section).toBe("navigation");
  });
});
