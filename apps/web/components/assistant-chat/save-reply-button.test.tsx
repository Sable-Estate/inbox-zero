/** @vitest-environment jsdom */

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const { mockExecute, mockUseAction, mockToastError } = vi.hoisted(() => ({
  mockExecute: vi.fn(),
  mockUseAction: vi.fn(),
  mockToastError: vi.fn(),
}));

vi.mock("next-safe-action/hooks", () => ({
  useAction: mockUseAction,
}));
vi.mock("@/providers/EmailAccountProvider", () => ({
  useAccount: () => ({ emailAccountId: "account-1" }),
}));
vi.mock("@/components/Toast", () => ({
  toastError: mockToastError,
}));
vi.mock("@/utils/actions/outputs", () => ({
  saveOutputFromChatAction: { bind: () => "bound-action" },
}));

import { SaveReplyButton } from "@/components/assistant-chat/save-reply-button";

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("SaveReplyButton", () => {
  it("saves on click and flips to Saved with an Open link", () => {
    let onSuccess: ((args: { data?: { id: string } }) => void) | undefined;
    mockUseAction.mockImplementation((_action, options) => {
      onSuccess = options?.onSuccess;
      return { execute: mockExecute, isExecuting: false };
    });

    render(<SaveReplyButton messageId="msg-1" />);
    fireEvent.click(screen.getByText("Save"));

    expect(mockExecute).toHaveBeenCalledWith({ messageId: "msg-1" });

    act(() => {
      onSuccess?.({ data: { id: "out_1" } });
    });

    expect(screen.getByText("Saved")).toBeTruthy();
    const openLink = screen.getByText("Open").closest("a");
    expect(openLink?.getAttribute("href")).toBe("/account-1/outputs/out_1");
  });

  it("up to 820 px Save and Open are full width and at least 44 px high", () => {
    let onSuccess: ((args: { data?: { id: string } }) => void) | undefined;
    mockUseAction.mockImplementation((_action, options) => {
      onSuccess = options?.onSuccess;
      return { execute: mockExecute, isExecuting: false };
    });

    render(<SaveReplyButton messageId="msg-1" />);
    expectPhoneSize(screen.getByRole("button", { name: "Save" }));

    act(() => onSuccess?.({ data: { id: "out_1" } }));
    expectPhoneSize(screen.getByRole("link", { name: "Open" }));
  });

  it("shows an error toast and stays a Save button when saving fails", () => {
    let onError: ((args: { error: unknown }) => void) | undefined;
    mockUseAction.mockImplementation((_action, options) => {
      onError = options?.onError;
      return { execute: mockExecute, isExecuting: false };
    });

    render(<SaveReplyButton messageId="msg-1" />);
    fireEvent.click(screen.getByText("Save"));

    act(() => {
      onError?.({ error: { serverError: "Nope" } });
    });

    expect(mockToastError).toHaveBeenCalledTimes(1);
    expect(screen.getByText("Save")).toBeTruthy();
    expect(screen.queryByText("Saved")).toBeNull();
  });
});

function expectPhoneSize(control: HTMLElement) {
  const classes = control.className.split(" ");
  expect(classes).toContain("max-[820px]:w-full");
  expect(classes).toContain("max-[820px]:min-h-11");
}
