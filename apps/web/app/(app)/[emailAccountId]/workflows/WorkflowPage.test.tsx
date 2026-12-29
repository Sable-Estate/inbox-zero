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

import {
  confirmWorkflowAction,
  startRunAction,
  undoSendAction,
} from "@/utils/actions/workflows";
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
  summary: { state: "running" },
  steps: [{ id: "s1", do: "send", status: "claimed", code: null, found: null }],
};

function mount(
  canRun: boolean,
  options: {
    wf?: Record<string, unknown>;
    runs?: () => unknown[];
  } = {},
) {
  const runsUrl = "/api/user/workflows/wf-1/runs";
  const shown = { ...workflow, ...options.wf };
  const runsNow = options.runs ?? (() => [heldRun]);
  render(
    <SWRConfig
      value={{
        provider: () => new Map(),
        dedupingInterval: 0,
        fetcher: async (key: string) =>
          key === runsUrl
            ? { ok: true, value: { runs: runsNow(), before: null } }
            : {
                ok: true,
                value: { workflow: shown, canShare: false, canRun },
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

  it("loads the runs at once after a press and asks again until the new run is finished", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      let list: unknown[] = [];
      const newRun = (finished: boolean) => ({
        ...heldRun,
        id: "r2",
        byHand: true,
        createdAt: new Date().toISOString(),
        finished,
        summary: finished
          ? { state: "done", at: "2026-12-20T08:00:00.000Z" }
          : { state: "running" },
        steps: [
          {
            id: "s1",
            do: "find",
            status: finished ? "done" : "claimed",
            code: null,
            found: finished ? 2 : null,
          },
        ],
      });
      vi.mocked(startRunAction).mockImplementation((async () => {
        list = [newRun(false)];
        return { data: { ok: true, value: { runId: "r2" } } };
      }) as never);
      mount(true, { runs: () => list });
      await vi.advanceTimersByTimeAsync(50);
      const button = screen.getByRole("button", { name: "Run now" });
      fireEvent.click(button);
      await vi.advanceTimersByTimeAsync(50);
      // The new run is on the screen without any other press.
      expect(screen.getByText("1. Find: Running")).toBeTruthy();
      // While it runs a second press starts nothing.
      const again = screen.getByRole("button", { name: "Run now" });
      expect((again as HTMLButtonElement).disabled).toBe(true);
      fireEvent.click(again);
      expect(startRunAction).toHaveBeenCalledTimes(1);

      list = [newRun(true)];
      await vi.advanceTimersByTimeAsync(5100);
      expect(screen.getByText("1. Find: Found 2")).toBeTruthy();
      expect(screen.getByText("Done")).toBeTruthy();
      expect(
        (screen.getByRole("button", { name: "Run now" }) as HTMLButtonElement)
          .disabled,
      ).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops waiting for a run that never shows up, and the last read ends the waiting on the page", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      vi.mocked(startRunAction).mockResolvedValueOnce({
        data: { ok: true, value: { runId: "r-missing" } },
      } as never);
      mount(true, { runs: () => [] });
      await vi.advanceTimersByTimeAsync(50);
      fireEvent.click(screen.getByRole("button", { name: "Run now" }));
      await vi.advanceTimersByTimeAsync(50);
      expect(
        (screen.getByRole("button", { name: "Run now" }) as HTMLButtonElement)
          .disabled,
      ).toBe(true);
      await vi.advanceTimersByTimeAsync(3 * 60_000 + 6000);
      expect(
        (screen.getByRole("button", { name: "Run now" }) as HTMLButtonElement)
          .disabled,
      ).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    "needs_confirmation",
    "off",
  ])("asks the one confirmation at the press when sending is not allowed yet and the workflow is %s", async (state) => {
    vi.mocked(confirmWorkflowAction).mockResolvedValueOnce({
      data: { ok: true, value: { ...workflow, confirmed: true } },
    } as never);
    vi.mocked(startRunAction).mockResolvedValue({
      data: { ok: true, value: { runId: "r1" } },
    } as never);
    mount(true, {
      wf: {
        outgoing: true,
        outgoing_hash: "h1",
        confirmed: false,
        state,
        steps: [{ id: "s1", do: "send", instruction: "Mail it", to: ["me"] }],
        outgoingLines: [
          {
            stepId: "s1",
            do: "send",
            to: ["me"],
            mailbox: { state: "none" },
            text: "Mail it",
          },
        ],
      },
    });
    fireEvent.click(await screen.findByRole("button", { name: "Run now" }));
    await screen.findByText("Allow this workflow to send?");
    expect(startRunAction).not.toHaveBeenCalled();
    const allow = screen
      .getAllByRole("button", { name: "Allow sending" })
      .at(-1) as HTMLElement;
    fireEvent.click(allow);
    await waitFor(() => expect(startRunAction).toHaveBeenCalledTimes(1));
    expect(confirmWorkflowAction).toHaveBeenCalledTimes(1);
  });

  it("does not ask at all when sending is allowed", async () => {
    vi.mocked(startRunAction).mockResolvedValue({
      data: { ok: true, value: { runId: "r1" } },
    } as never);
    mount(true, {
      wf: { outgoing: true, outgoing_hash: "h1", confirmed: true },
    });
    fireEvent.click(await screen.findByRole("button", { name: "Run now" }));
    await waitFor(() => expect(startRunAction).toHaveBeenCalledTimes(1));
    expect(screen.queryByText("Allow this workflow to send?")).toBeNull();
  });

  it("says Off on the switch when the workflow is off", async () => {
    mount(true, { wf: { state: "off" } });
    await screen.findByRole("button", { name: "Run now" });
    expect(screen.getByText("Off")).toBeTruthy();
    expect(screen.queryByText("On")).toBeNull();
  });

  it("says Undone on the step at once after Undo", async () => {
    vi.mocked(undoSendAction).mockResolvedValueOnce({
      data: "cancelled",
    } as never);
    mount(true);
    fireEvent.click(await screen.findByRole("button", { name: "Undo" }));
    await screen.findByText("1. Send: Undone");
  });
});
