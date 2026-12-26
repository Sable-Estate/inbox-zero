// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ThreadActionsMenu } from "./ThreadActionsMenu";

vi.mock("@/utils/actions/projects", () => ({
  addToProjectAction: {},
  createProjectAction: {},
}));
vi.mock("@/providers/EmailAccountProvider", () => ({
  useAccount: () => ({ provider: "google", userEmail: "user@example.com" }),
}));

vi.mock("@/app/(app)/[emailAccountId]/mail/use-sender-commands", () => ({
  useSenderCommands: () => ({
    canUnsubscribe: false,
    canManageAutoArchive: false,
    isUnsubscribeDisabled: false,
    unsubscribeLabel: "",
    isAutoArchived: false,
    isAutoArchiveStatusLoading: false,
    isUpdatingAutoArchive: false,
    onToggleAutoArchive: vi.fn(),
    onUnsubscribe: vi.fn(),
    PremiumModal: () => null,
  }),
}));

vi.mock("@/app/(app)/[emailAccountId]/assistant/RuleDialog", () => ({
  RuleDialog: () => null,
}));

const { isMobile } = vi.hoisted(() => ({ isMobile: { current: false } }));
vi.mock("@/hooks/use-mobile", () => ({
  useIsMobile: () => isMobile.current,
}));

afterEach(() => {
  cleanup();
  isMobile.current = false;
});

describe("ThreadActionsMenu", () => {
  it("has no Forward entry on a computer-width screen", () => {
    render(
      <ThreadActionsMenu
        isStarred={false}
        message={null}
        onDelete={vi.fn()}
        onForward={vi.fn()}
        onMarkSpam={vi.fn()}
        onToggleStar={vi.fn()}
        open
        receivedMessage={null}
      />,
    );
    expect(screen.queryByText("Forward")).toBeNull();
  });

  it("drops Forward into the menu on a phone-width screen", () => {
    isMobile.current = true;
    const onForward = vi.fn();
    render(
      <ThreadActionsMenu
        isStarred={false}
        message={null}
        onDelete={vi.fn()}
        onForward={onForward}
        onMarkSpam={vi.fn()}
        onToggleStar={vi.fn()}
        open
        receivedMessage={null}
      />,
    );
    fireEvent.click(screen.getByText("Forward"));
    expect(onForward).toHaveBeenCalledOnce();
  });

  it("has no Forward entry on a phone when there is nothing to forward", () => {
    isMobile.current = true;
    render(
      <ThreadActionsMenu
        isStarred={false}
        message={null}
        onDelete={vi.fn()}
        onMarkSpam={vi.fn()}
        onToggleStar={vi.fn()}
        open
        receivedMessage={null}
      />,
    );
    expect(screen.queryByText("Forward")).toBeNull();
  });
});
