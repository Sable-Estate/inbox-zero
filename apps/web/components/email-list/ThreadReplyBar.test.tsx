// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ThreadReplyBar } from "@/components/email-list/ThreadReplyBar";

vi.mock("@/components/Tooltip", () => ({
  Tooltip: ({ children }: { children: React.ReactNode }) => children,
}));

const { isMobile } = vi.hoisted(() => ({ isMobile: { current: false } }));
vi.mock("@/hooks/use-mobile", () => ({
  useIsMobile: () => isMobile.current,
}));

afterEach(() => {
  cleanup();
  isMobile.current = false;
});

describe("ThreadReplyBar", () => {
  it("shows Reply and Forward, but not Reply all, when it isn't available", () => {
    render(
      <ThreadReplyBar
        canReplyAll={false}
        onForward={vi.fn()}
        onReply={vi.fn()}
        onReplyAll={vi.fn()}
      />,
    );
    expect(screen.getByRole("button", { name: "Reply" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Forward" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Reply all" })).toBeNull();
  });

  it("shows Reply all when it is available, and calls through on click", () => {
    const onReply = vi.fn();
    const onReplyAll = vi.fn();
    const onForward = vi.fn();
    render(
      <ThreadReplyBar
        canReplyAll
        onForward={onForward}
        onReply={onReply}
        onReplyAll={onReplyAll}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Reply" }));
    fireEvent.click(screen.getByRole("button", { name: "Reply all" }));
    fireEvent.click(screen.getByRole("button", { name: "Forward" }));
    expect(onReply).toHaveBeenCalledOnce();
    expect(onReplyAll).toHaveBeenCalledOnce();
    expect(onForward).toHaveBeenCalledOnce();
  });

  it("drops Forward from the bar on a phone-width screen", () => {
    isMobile.current = true;
    render(
      <ThreadReplyBar
        canReplyAll
        onForward={vi.fn()}
        onReply={vi.fn()}
        onReplyAll={vi.fn()}
      />,
    );
    expect(screen.getByRole("button", { name: "Reply" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Reply all" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Forward" })).toBeNull();
  });

  it("shows Review draft reply instead of Reply when an assistant draft is pending", () => {
    const onReview = vi.fn();
    render(
      <ThreadReplyBar
        assistantDraft={{ reviewed: false, onReview }}
        canReplyAll={false}
        onForward={vi.fn()}
        onReply={vi.fn()}
        onReplyAll={vi.fn()}
      />,
    );
    expect(screen.queryByRole("button", { name: "Reply" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Review draft reply" }));
    expect(onReview).toHaveBeenCalledOnce();
  });

  it("shows Continue draft once the assistant draft has already been reviewed", () => {
    render(
      <ThreadReplyBar
        assistantDraft={{ reviewed: true, onReview: vi.fn() }}
        canReplyAll={false}
        onForward={vi.fn()}
        onReply={vi.fn()}
        onReplyAll={vi.fn()}
      />,
    );
    expect(screen.getByRole("button", { name: "Continue draft" })).toBeTruthy();
    expect(
      screen.queryByRole("button", { name: "Review draft reply" }),
    ).toBeNull();
  });
});
