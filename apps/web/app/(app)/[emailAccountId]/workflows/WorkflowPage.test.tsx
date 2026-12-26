/** @vitest-environment jsdom */

import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { SWRConfig } from "swr";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const toasts = vi.hoisted(() => ({
  success: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
}));

vi.mock("@/providers/EmailAccountProvider", () => ({
  useAccount: () => ({ emailAccountId: "account-1" }),
}));
vi.mock("@/utils/actions/workflows", () => ({
  startRunAction: vi.fn(),
  undoSendAction: vi.fn(),
  hideWorkflowAction: vi.fn(),
  removeWorkflowAction: vi.fn(),
  switchWorkflowAction: vi.fn(),
  restoreWorkflowAction: vi.fn(),
  shareWorkflowAction: vi.fn(),
  copyWorkflowAction: vi.fn(),
  confirmWorkflowAction: vi.fn(),
}));
vi.mock("@/utils/actions/email-account-cookie", () => ({}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));
vi.mock("@/components/Toast", () => ({
  toastSuccess: toasts.success,
  toastError: toasts.error,
  toastInfo: toasts.info,
  toastUndo: vi.fn(),
}));

import { startRunAction, undoSendAction } from "@/utils/actions/workflows";
import { WorkflowPage } from "./WorkflowPage";
import { workflowKey } from "./workflow-operations";

const workflow = {
  id: "wf-1",
  version: 1,
  name: "Weekly invoices",
  kind: "workflow",
  trigger: { type: "schedule", days: [1], time: "08:00", time_zone: "UTC" },
  steps: [{ id: "s1", do: "find", instruction: "Open invoices" }],
  app: "raven-elite",
  outgoing: false,
  outgoing_hash: null,
  confirmed: true,
  state: "ready",
  missing_mailboxes: [],
  outgoingLines: [],
  mine: true,
};

const heldRun = {
  id: "run-1",
  createdAt: "2026-12-20T08:00:00.000Z",
  byHand: false,
  finished: false,
  steps: [{ id: "s1", do: "send", status: "claimed" }],
};

function mount(canRun: boolean) {
  const runsUrl = "/api/user/workflows/wf-1/runs";
  render(
    <SWRConfig
      value={{
        provider: () => new Map(),
        dedupingInterval: 0,
        fetcher: async (key: string) =>
          key === runsUrl
            ? { ok: true, value: { runs: [heldRun], before: null } }
            : {
                ok: true,
                value: { workflow, canShare: false, canRun },
              },
      }}
    >
      <WorkflowPage workflowId="wf-1" />
    </SWRConfig>,
  );
  return workflowKey("wf-1", "account-1");
}

beforeEach(() => vi.clearAllMocks());
afterEach(cleanup);

describe("workflow page with the runner", () => {
  it("shows Run now and Undo, and does not say that workflows can't start by themselves", async () => {
    mount(true);
    expect(await screen.findByRole("button", { name: "Run now" })).toBeTruthy();
    expect(await screen.findByRole("button", { name: "Undo" })).toBeTruthy();
    expect(screen.queryByText(/don't start by themselves/)).toBeNull();
  });

  it("hides Run now and Undo without the runner", async () => {
    mount(false);
    await screen.findByText(/don't start by themselves/);
    expect(screen.queryByRole("button", { name: "Run now" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
  });

  it("a press starts one run and says that it runs; pressed twice it asks with one click id", async () => {
    vi.mocked(startRunAction).mockImplementation(
      () =>
        new Promise((resolve) =>
          setTimeout(
            () => resolve({ data: { ok: true, value: { runId: "r1" } } }),
            20,
          ),
        ) as never,
    );
    mount(true);
    const button = await screen.findByRole("button", { name: "Run now" });
    fireEvent.click(button);
    fireEvent.click(button);
    await waitFor(() =>
      expect(toasts.success).toHaveBeenCalledWith({ description: "Started" }),
    );
    const ids = vi.mocked(startRunAction).mock.calls.map((c) => c[1].clickId);
    expect(new Set(ids).size).toBe(1);
    expect(vi.mocked(startRunAction).mock.calls.length).toBeLessThanOrEqual(2);
  });

  it("says in plain words that nothing was started when the engine is off or does not answer", async () => {
    vi.mocked(startRunAction).mockResolvedValueOnce({
      data: { ok: false, problem: "off" },
    } as never);
    mount(true);
    fireEvent.click(await screen.findByRole("button", { name: "Run now" }));
    await waitFor(() =>
      expect(toasts.error).toHaveBeenCalledWith({
        description: "Raven Elite is switched off, so nothing was started.",
      }),
    );

    vi.mocked(startRunAction).mockResolvedValueOnce({
      data: { ok: false, problem: "unreachable" },
    } as never);
    fireEvent.click(screen.getByRole("button", { name: "Run now" }));
    await waitFor(() =>
      expect(toasts.error).toHaveBeenLastCalledWith({
        description:
          "Couldn't reach Raven Elite, so nothing was started. Try again.",
      }),
    );
    expect(toasts.success).not.toHaveBeenCalled();
  });

  it("takes back a letter that waits, and says when it was too late", async () => {
    vi.mocked(undoSendAction).mockResolvedValueOnce({
      data: "cancelled",
    } as never);
    mount(true);
    fireEvent.click(await screen.findByRole("button", { name: "Undo" }));
    await waitFor(() =>
      expect(toasts.success).toHaveBeenCalledWith({
        description: "Cancelled. It was not sent.",
      }),
    );
    expect(undoSendAction).toHaveBeenCalledWith("account-1", {
      runId: "run-1",
      stepId: "s1",
    });

    // The Undo button is gone after a success.
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Undo" })).toBeNull(),
    );
  });

  it("says it was too late when the letter had left", async () => {
    vi.mocked(undoSendAction).mockResolvedValueOnce({
      data: "too_late",
    } as never);
    mount(true);
    fireEvent.click(await screen.findByRole("button", { name: "Undo" }));
    await waitFor(() =>
      expect(toasts.success).toHaveBeenLastCalledWith({
        description: "It was too late to undo",
      }),
    );
  });

  it("does not say too late when taking the letter back failed, and offers Try again", async () => {
    vi.mocked(undoSendAction).mockResolvedValueOnce({
      data: "failed",
    } as never);
    mount(true);
    fireEvent.click(await screen.findByRole("button", { name: "Undo" }));
    await waitFor(() =>
      expect(toasts.info).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "Couldn't take it back",
          description: "The letter may still be sent.",
          action: expect.objectContaining({ label: "Try again" }),
        }),
      ),
    );
    expect(toasts.success).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Undo" })).toBeTruthy();
  });

  it("says it is starting to a second press, and says gone and not started in their own words", async () => {
    vi.mocked(startRunAction).mockResolvedValueOnce({
      data: { ok: false, problem: "starting" },
    } as never);
    mount(true);
    fireEvent.click(await screen.findByRole("button", { name: "Run now" }));
    await waitFor(() =>
      expect(toasts.info).toHaveBeenCalledWith(
        expect.objectContaining({ title: "It's starting" }),
      ),
    );
    expect(toasts.error).not.toHaveBeenCalled();

    vi.mocked(startRunAction).mockResolvedValueOnce({
      data: { ok: false, problem: "gone" },
    } as never);
    fireEvent.click(screen.getByRole("button", { name: "Run now" }));
    await waitFor(() =>
      expect(toasts.error).toHaveBeenLastCalledWith({
        description: "This workflow is gone, so nothing was started.",
      }),
    );
    vi.mocked(startRunAction).mockResolvedValueOnce({
      data: { ok: false, problem: "not_started" },
    } as never);
    fireEvent.click(screen.getByRole("button", { name: "Run now" }));
    await waitFor(() =>
      expect(toasts.error).toHaveBeenLastCalledWith({
        description: "Raven Elite did not start it, so nothing was started.",
      }),
    );
  });
});
