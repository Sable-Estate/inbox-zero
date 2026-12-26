/** @vitest-environment jsdom */

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const {
  mockUseSwr,
  mockUseSWRConfig,
  mockScopedMutate,
  mockPush,
  mockExecuteDelete,
  mockRestoreOutputAction,
  mockUseAction,
  mockToastUndo,
  mockToastSuccess,
  mockToastError,
} = vi.hoisted(() => ({
  mockUseSwr: vi.fn(),
  mockUseSWRConfig: vi.fn(),
  mockScopedMutate: vi.fn(),
  mockPush: vi.fn(),
  mockExecuteDelete: vi.fn(),
  mockRestoreOutputAction: vi.fn(),
  mockUseAction: vi.fn(),
  mockToastUndo: vi.fn(),
  mockToastSuccess: vi.fn(),
  mockToastError: vi.fn(),
}));

vi.mock("swr", () => ({
  default: mockUseSwr,
  useSWRConfig: mockUseSWRConfig,
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: mockPush }),
}));
vi.mock("@/providers/EmailAccountProvider", () => ({
  useAccount: () => ({ emailAccountId: "account-1" }),
}));
vi.mock("next-safe-action/hooks", () => ({
  useAction: mockUseAction,
}));
vi.mock("@/utils/actions/outputs", () => ({
  deleteOutputAction: { bind: () => "bound-delete" },
  restoreOutputAction: mockRestoreOutputAction,
}));
vi.mock("@/components/Toast", () => ({
  toastUndo: mockToastUndo,
  toastSuccess: mockToastSuccess,
  toastError: mockToastError,
}));
vi.mock("@/components/outputs/saved-output-text", () => ({
  SavedOutputText: ({ text }: { text: string }) => <div>{text}</div>,
}));
vi.mock("@/utils/actions/email-account-cookie", () => ({}));

import { OutputDetail } from "./OutputDetail";

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

beforeEach(() => {
  mockUseSWRConfig.mockReturnValue({ mutate: mockScopedMutate });
});

const baseOutput = {
  id: "out_1",
  title: "Harbor lease: what is still open",
  text: "Two points are open: notice period and the roof.",
  appName: null,
  madeAt: new Date("2026-12-20T10:00:00Z").toISOString(),
  sources: [
    {
      id: "src_1",
      kind: "EMAIL",
      emailAccountId: "account-1",
      messageId: "msg_1",
      threadId: "thread_1",
      conversationId: null,
      fileId: null,
      title: "Harbor lease: draft 3 attached",
      link: "/account-1/mail?thread-id=thread_1",
      available: true,
    },
    {
      id: "src_2",
      kind: "FILE",
      emailAccountId: null,
      messageId: null,
      threadId: null,
      conversationId: null,
      fileId: "file_1",
      title: null,
      link: null,
      available: false,
    },
  ],
};

describe("OutputDetail", () => {
  it("renders the title, text and sources, with an unavailable one marked", () => {
    mockUseSwr.mockReturnValue({
      data: baseOutput,
      error: undefined,
      isLoading: false,
    });
    mockUseAction.mockReturnValue({
      execute: mockExecuteDelete,
      isExecuting: false,
    });

    render(<OutputDetail outputId="out_1" />);

    expect(screen.getByText(baseOutput.title)).toBeTruthy();
    expect(screen.getByText(baseOutput.text)).toBeTruthy();
    expect(screen.getByText(/From the assistant/)).toBeTruthy();
    expect(screen.getByText("Harbor lease: draft 3 attached")).toBeTruthy();
    expect(screen.getByText("No longer available")).toBeTruthy();
  });

  it("shows From <app> for an output saved by an AI app", () => {
    mockUseSwr.mockReturnValue({
      data: { ...baseOutput, appName: "Acme Bot" },
      error: undefined,
      isLoading: false,
    });
    mockUseAction.mockReturnValue({
      execute: mockExecuteDelete,
      isExecuting: false,
    });

    render(<OutputDetail outputId="out_1" />);

    expect(screen.getByText(/From Acme Bot/)).toBeTruthy();
  });

  it("deletes, navigates to the list, and offers Undo", () => {
    mockUseSwr.mockReturnValue({
      data: baseOutput,
      error: undefined,
      isLoading: false,
    });
    let onDeleteSuccess: (() => void) | undefined;
    mockUseAction.mockImplementation((_action: string, options) => {
      onDeleteSuccess = options?.onSuccess;
      return { execute: mockExecuteDelete, isExecuting: false };
    });

    render(<OutputDetail outputId="out_1" />);
    fireEvent.click(screen.getByText("Delete"));

    expect(mockExecuteDelete).toHaveBeenCalledWith({ outputId: "out_1" });

    act(() => {
      onDeleteSuccess?.();
    });

    expect(mockPush).toHaveBeenCalledWith("/account-1/outputs");
    expect(mockToastUndo).toHaveBeenCalledTimes(1);
  });

  it("restores and refreshes the outputs list and detail cache without a reload", async () => {
    mockUseSwr.mockReturnValue({
      data: baseOutput,
      error: undefined,
      isLoading: false,
    });
    mockUseAction.mockReturnValue({
      execute: mockExecuteDelete,
      isExecuting: false,
    });
    mockRestoreOutputAction.mockResolvedValue({ data: undefined });

    render(<OutputDetail outputId="out_1" />);
    fireEvent.click(screen.getByText("Delete"));
    const onSuccess = mockUseAction.mock.calls[0][1]?.onSuccess;
    act(() => {
      onSuccess?.();
    });

    const undoOptions = mockToastUndo.mock.calls[0][0];
    await act(async () => {
      await undoOptions.onUndo();
    });

    expect(mockRestoreOutputAction).toHaveBeenCalledWith({
      outputId: "out_1",
    });
    expect(mockScopedMutate).toHaveBeenCalledTimes(1);
    const keyMatcher = mockScopedMutate.mock.calls[0][0];
    expect(keyMatcher("/api/user/outputs")).toBe(true);
    expect(keyMatcher("/api/user/outputs?cursor=abc")).toBe(true);
    expect(keyMatcher("/api/user/outputs/out_1")).toBe(true);
    expect(keyMatcher("/api/user/other")).toBe(false);
  });

  it("tells the person when Undo fails", async () => {
    mockUseSwr.mockReturnValue({
      data: baseOutput,
      error: undefined,
      isLoading: false,
    });
    mockUseAction.mockReturnValue({
      execute: mockExecuteDelete,
      isExecuting: false,
    });
    mockRestoreOutputAction.mockResolvedValue({
      serverError: "Output not found.",
    });

    render(<OutputDetail outputId="out_1" />);
    fireEvent.click(screen.getByText("Delete"));
    const onSuccess = mockUseAction.mock.calls[0][1]?.onSuccess;
    act(() => {
      onSuccess?.();
    });

    const undoOptions = mockToastUndo.mock.calls[0][0];
    await act(async () => {
      await undoOptions.onUndo();
    });

    expect(mockToastError).toHaveBeenCalledTimes(1);
    expect(mockScopedMutate).not.toHaveBeenCalled();
  });

  it("copies the text to the clipboard", async () => {
    mockUseSwr.mockReturnValue({
      data: baseOutput,
      error: undefined,
      isLoading: false,
    });
    mockUseAction.mockReturnValue({
      execute: mockExecuteDelete,
      isExecuting: false,
    });
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.assign(navigator, { clipboard: { writeText } });

    render(<OutputDetail outputId="out_1" />);
    await act(async () => {
      fireEvent.click(screen.getByText("Copy"));
    });

    expect(writeText).toHaveBeenCalledWith(baseOutput.text);
    expect(mockToastSuccess).toHaveBeenCalledTimes(1);
  });
});
