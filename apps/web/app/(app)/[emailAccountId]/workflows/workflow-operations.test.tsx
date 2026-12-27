/** @vitest-environment jsdom */

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { toast } from "sonner";
import { SWRConfig } from "swr";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const server = vi.hoisted(() => ({
  hide: vi.fn(),
  remove: vi.fn(),
  sw: vi.fn(),
  restore: vi.fn(),
  share: vi.fn(),
  cleanUp: vi.fn(),
}));
vi.mock("@/providers/EmailAccountProvider", () => ({
  useAccount: () => ({ emailAccountId: "account-1" }),
}));
vi.mock("@/utils/actions/workflows", () => ({
  hideWorkflowAction: (_a: string, i: unknown) => server.hide(i),
  removeWorkflowAction: (_a: string, i: unknown) => server.remove(i),
  switchWorkflowAction: (_a: string, i: unknown) => server.sw(i),
  restoreWorkflowAction: (_a: string, i: unknown) => server.restore(i),
  shareWorkflowAction: (_a: string, i: unknown) => server.share(i),
  copyWorkflowAction: vi.fn(),
  cleanUpGoneWorkflowAction: (_a: string, i: unknown) => server.cleanUp(i),
}));
vi.mock("@/utils/actions/email-account-cookie", () => ({}));

import { toastUndo, Toaster, undoLatestToast } from "@/components/Toast";
import type { WorkflowView } from "@/utils/workflows/view";
import {
  readNow,
  useHiddenIds,
  useWorkflowOperations,
} from "./workflow-operations";

const view = (state: WorkflowView["state"] = "ready"): WorkflowView =>
  ({
    id: "wf-1",
    version: 3,
    name: "Plan",
    state,
    confirmed: true,
    steps: [],
  }) as unknown as WorkflowView;

function Harness({ workflow }: { workflow: WorkflowView }) {
  const ops = useWorkflowOperations();
  const hiddenIds = useHiddenIds();
  return (
    <>
      <p data-testid="hidden">{hiddenIds.join(",")}</p>
      <button type="button" onClick={() => ops.deleteOne(workflow)}>
        delete
      </button>
      <button type="button" onClick={() => ops.switchOne(workflow, false)}>
        off
      </button>
      <button type="button" onClick={() => ops.shareOne(workflow, false)}>
        unshare
      </button>
      <button type="button" onClick={() => ops.goBackTo(workflow, 1)}>
        back
      </button>
      <button type="button" onClick={() => ops.offerSavedUndo(workflow)}>
        first save
      </button>
    </>
  );
}

const cache = new Map();

function mountWith(workflow = view()) {
  render(
    <SWRConfig value={{ provider: () => cache, fetcher: async () => null }}>
      <Toaster />
      <Harness workflow={workflow} />
    </SWRConfig>,
  );
}

const ok = { data: { ok: true, value: { version: 4 } } };

const pendingTimers = new Set<ReturnType<typeof setTimeout>>();

beforeEach(() => {
  pendingTimers.clear();
  const realSet = globalThis.setTimeout;
  const realClear = globalThis.clearTimeout;
  vi.spyOn(globalThis, "setTimeout").mockImplementation(((
    callback: () => void,
    ms?: number,
    ...args: unknown[]
  ) => {
    const id: ReturnType<typeof setTimeout> = realSet(
      () => {
        pendingTimers.delete(id);
        callback();
      },
      ms,
      ...args,
    );
    pendingTimers.add(id);
    return id;
  }) as typeof setTimeout);
  vi.spyOn(globalThis, "clearTimeout").mockImplementation(((
    id?: ReturnType<typeof setTimeout>,
  ) => {
    if (id !== undefined) pendingTimers.delete(id);
    realClear(id);
  }) as typeof clearTimeout);
  server.hide.mockResolvedValue(ok);
  server.remove.mockResolvedValue({ data: { ok: true, value: true } });
  server.sw.mockResolvedValue(ok);
  server.restore.mockResolvedValue(ok);
  server.share.mockResolvedValue(ok);
  server.cleanUp.mockResolvedValue({ data: { ok: true, value: true } });
});
afterEach(async () => {
  // While the screen is still there, so the pending Undo has its cache.
  await act(async () => {
    await undoLatestToast().catch(() => false);
  });
  toast.dismiss();
  cleanup();
  // The message box takes a moment to let go of a closed notice; nothing of it
  // is left to fire into a later test.
  await vi.waitFor(() => expect(pendingTimers.size).toBe(0), {
    timeout: 2000,
  });
  const left = pendingTimers.size;
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.useRealTimers();
  expect(left).toBe(0);
});

async function deleteIt(workflow = view()) {
  mountWith(workflow);
  fireEvent.click(screen.getByText("delete"));
  await screen.findByText("Workflow deleted");
  expect(server.hide).toHaveBeenCalledWith({ id: "wf-1" });
  expect(server.remove).not.toHaveBeenCalled();
}

describe("delete is final in the engine, so it waits for the notice to go", () => {
  it("sends DELETE once when the time runs out", async () => {
    await deleteIt();
    await waitFor(() => expect(server.remove).toHaveBeenCalledTimes(1), {
      timeout: 8000,
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(server.remove).toHaveBeenCalledTimes(1);
  }, 15_000);

  it("sends DELETE once when its X is pressed", async () => {
    await deleteIt();
    fireEvent.click(screen.getByLabelText("Close toast"));
    await waitFor(() => expect(server.remove).toHaveBeenCalledTimes(1));
  });

  it("sends DELETE once when another notice replaces it", async () => {
    await deleteIt();
    act(() => {
      toastUndo({ message: "Something else", onUndo: vi.fn() });
    });
    await waitFor(() => expect(server.remove).toHaveBeenCalledTimes(1));
  });

  it("never sends DELETE after Undo, and switches it on again only if it was on", async () => {
    await deleteIt(view("ready"));
    fireEvent.click(await screen.findByText("Undo"));
    await waitFor(() =>
      expect(server.sw).toHaveBeenCalledWith({ id: "wf-1", on: true }),
    );
    await new Promise((resolve) => setTimeout(resolve, 5000));
    expect(server.remove).not.toHaveBeenCalled();
  }, 15_000);

  it("does not switch an off workflow on when Undo is pressed", async () => {
    await deleteIt(view("off"));
    fireEvent.click(await screen.findByText("Undo"));
    await waitFor(() =>
      expect(screen.queryByText("Workflow deleted")).toBeNull(),
    );
    expect(server.sw).not.toHaveBeenCalled();
    expect(server.remove).not.toHaveBeenCalled();
  });

  it("treats the keyboard undo as an Undo, not a DELETE", async () => {
    await deleteIt();
    await act(async () => {
      await undoLatestToast();
    });
    await waitFor(() =>
      expect(server.sw).toHaveBeenCalledWith({ id: "wf-1", on: true }),
    );
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(server.remove).not.toHaveBeenCalled();
  });

  it("sends nothing when the tab is closed before the notice goes", async () => {
    await deleteIt();
    cleanup();
    expect(server.remove).not.toHaveBeenCalled();
  });

  it("brings it back and says nothing was lost when hiding fails", async () => {
    server.hide.mockResolvedValue({
      data: { ok: false, problem: "unreachable" },
    });
    mountWith();
    fireEvent.click(screen.getByText("delete"));
    await screen.findByText("Couldn't reach Raven Elite. Try again.");
    expect(screen.queryByText("Workflow deleted")).toBeNull();
    expect(server.remove).not.toHaveBeenCalled();
  });
});

describe("a final delete that does not work", () => {
  it("says it is still here, switched off, and brings the row back, after the server's two tries failed", async () => {
    await deleteIt();
    server.remove.mockResolvedValue({
      data: { ok: false, problem: "unreachable" },
    });
    expect(screen.getByTestId("hidden").textContent).toBe("wf-1");
    fireEvent.click(screen.getByLabelText("Close toast"));
    await screen.findByText(
      "Couldn't delete it. It is still here, switched off.",
    );
    await waitFor(() =>
      expect(screen.getByTestId("hidden").textContent).toBe(""),
    );
  });

  it("says nothing when the engine says it is gone already", async () => {
    await deleteIt();
    server.remove.mockResolvedValue({ data: { ok: false, problem: "gone" } });
    fireEvent.click(screen.getByLabelText("Close toast"));
    await waitFor(() => expect(server.remove).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(screen.getByTestId("hidden").textContent).toBe(""),
    );
    expect(screen.queryByText(/Couldn't delete it/)).toBeNull();
    expect(screen.queryByText("This workflow is gone")).toBeNull();
  });

  it("reads it again when the delete got no answer, and says nothing when it is gone", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        json: async () => ({ ok: false, problem: "gone" }),
      })),
    );
    try {
      await deleteIt();
      server.remove.mockResolvedValue({
        data: { ok: false, problem: "unreachable" },
      });
      fireEvent.click(screen.getByLabelText("Close toast"));
      await waitFor(() => expect(server.remove).toHaveBeenCalledTimes(1));
      await waitFor(() =>
        expect(screen.getByTestId("hidden").textContent).toBe(""),
      );
      expect(screen.queryByText(/Couldn't delete it/)).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("cleans up on the server when the delete got no answer and the workflow is gone", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        json: async () => ({ ok: false, problem: "gone" }),
      })),
    );
    try {
      await deleteIt();
      server.remove.mockResolvedValue({
        data: { ok: false, problem: "unreachable" },
      });
      fireEvent.click(screen.getByLabelText("Close toast"));
      await waitFor(() => expect(server.cleanUp).toHaveBeenCalledTimes(1));
      expect(server.cleanUp).toHaveBeenCalledWith({ id: "wf-1" });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("tries a failed clean-up once more, then logs the id only and shows no message", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        json: async () => ({ ok: false, problem: "gone" }),
      })),
    );
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      server.cleanUp.mockResolvedValue({
        data: { ok: false, problem: "unreachable" },
      });
      await deleteIt();
      server.remove.mockResolvedValue({
        data: { ok: false, problem: "unreachable" },
      });
      fireEvent.click(screen.getByLabelText("Close toast"));
      await waitFor(() => expect(server.cleanUp).toHaveBeenCalledTimes(2));
      await waitFor(() => expect(warn).toHaveBeenCalledTimes(1));
      expect(JSON.stringify(warn.mock.calls[0])).toContain("wf-1");
      expect(warn.mock.calls[0]).toHaveLength(2);
      expect(screen.queryByText(/Couldn't delete it/)).toBeNull();
    } finally {
      warn.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("does not try a clean-up again when the second try works", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        json: async () => ({ ok: false, problem: "gone" }),
      })),
    );
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      server.cleanUp
        .mockResolvedValueOnce({ data: { ok: false, problem: "unreachable" } })
        .mockResolvedValue({ data: { ok: true, value: true } });
      await deleteIt();
      server.remove.mockResolvedValue({
        data: { ok: false, problem: "unreachable" },
      });
      fireEvent.click(screen.getByLabelText("Close toast"));
      await waitFor(() => expect(server.cleanUp).toHaveBeenCalledTimes(2));
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("does not clean up when the delete got no answer and the workflow is still there", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        json: async () => ({ ok: true, value: { workflow: { id: "wf-1" } } }),
      })),
    );
    try {
      await deleteIt();
      server.remove.mockResolvedValue({
        data: { ok: false, problem: "unreachable" },
      });
      fireEvent.click(screen.getByLabelText("Close toast"));
      await screen.findByText(/Couldn't delete it/);
      expect(server.cleanUp).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("does not clean up again when the engine answered that it is gone", async () => {
    server.remove.mockResolvedValue({ data: { ok: false, problem: "gone" } });
    await deleteIt();
    fireEvent.click(screen.getByLabelText("Close toast"));
    await waitFor(() => expect(server.remove).toHaveBeenCalledTimes(1));
    await act(async () => {});
    expect(server.cleanUp).not.toHaveBeenCalled();
  });

  it("ends the time for Undo when a newer notice comes, as everywhere in the app", async () => {
    await deleteIt();
    const newer = vi.fn();
    act(() => {
      toastUndo({ message: "Something else", onUndo: newer });
    });
    await waitFor(() => expect(server.remove).toHaveBeenCalledTimes(1));
    await act(async () => {
      await undoLatestToast();
    });
    expect(newer).toHaveBeenCalledTimes(1);
    expect(server.sw).not.toHaveBeenCalled();
    expect(server.remove).toHaveBeenCalledTimes(1);
  });
});

describe("the notice after a first save", () => {
  const saved = (over: Partial<WorkflowView> = {}) =>
    ({ ...view(), version: 1, outgoing: false, ...over }) as WorkflowView;

  it("says switched on when it is on", async () => {
    mountWith(saved());
    fireEvent.click(screen.getByText("first save"));
    await screen.findByText("Workflow saved and switched on");
  });

  it("says only saved when it still needs the OK to send", async () => {
    mountWith(saved({ outgoing: true, confirmed: false }));
    fireEvent.click(screen.getByText("first save"));
    await screen.findByText("Workflow saved");
    expect(screen.queryByText("Workflow saved and switched on")).toBeNull();
  });

  it("deletes with the saved version on Undo", async () => {
    mountWith(saved());
    fireEvent.click(screen.getByText("first save"));
    fireEvent.click(await screen.findByText("Undo"));
    await waitFor(() =>
      expect(server.remove).toHaveBeenCalledWith({ id: "wf-1", ifVersion: 1 }),
    );
  });

  it("says nothing on Undo when the workflow is gone already", async () => {
    server.remove.mockResolvedValue({ data: { ok: false, problem: "gone" } });
    mountWith(saved());
    fireEvent.click(screen.getByText("first save"));
    fireEvent.click(await screen.findByText("Undo"));
    await waitFor(() => expect(server.remove).toHaveBeenCalledTimes(1));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(
      screen.queryByText("Couldn't undo. Look at the workflow."),
    ).toBeNull();
  });

  it("reads it again when the Undo got no answer, and says nothing when it is gone", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        json: async () => ({ ok: false, problem: "gone" }),
      })),
    );
    try {
      server.remove.mockResolvedValue({
        data: { ok: false, problem: "unreachable" },
      });
      mountWith(saved());
      fireEvent.click(screen.getByText("first save"));
      fireEvent.click(await screen.findByText("Undo"));
      await waitFor(() => expect(server.remove).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(fetch).toHaveBeenCalled());
      await waitFor(() => expect(server.cleanUp).toHaveBeenCalled());
      expect(
        screen.queryByText("Couldn't undo. Look at the workflow."),
      ).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("cleans up on the server when the Undo got no answer and the workflow is gone", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        json: async () => ({ ok: false, problem: "gone" }),
      })),
    );
    try {
      server.remove.mockResolvedValue({
        data: { ok: false, problem: "unreachable" },
      });
      mountWith(saved());
      fireEvent.click(screen.getByText("first save"));
      fireEvent.click(await screen.findByText("Undo"));
      await waitFor(() => expect(server.cleanUp).toHaveBeenCalledTimes(1));
      expect(server.cleanUp).toHaveBeenCalledWith({ id: "wf-1" });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("does not clean up when the Undo got no answer and the workflow is still there", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        json: async () => ({ ok: true, value: { workflow: { id: "wf-1" } } }),
      })),
    );
    try {
      server.remove.mockResolvedValue({
        data: { ok: false, problem: "unreachable" },
      });
      mountWith(saved());
      fireEvent.click(screen.getByText("first save"));
      fireEvent.click(await screen.findByText("Undo"));
      await screen.findByText("Couldn't undo. Look at the workflow.");
      expect(server.cleanUp).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("says it stays when it was changed meanwhile", async () => {
    server.remove.mockResolvedValue({
      data: { ok: false, problem: "changed" },
    });
    mountWith(saved());
    fireEvent.click(screen.getByText("first save"));
    fireEvent.click(await screen.findByText("Undo"));
    await screen.findByText("It was changed meanwhile, so it stays.");
  });
});

describe("reading again after a lost answer", () => {
  it("names the open mailbox like the first read, and encodes the id", async () => {
    const fetchMock = vi.fn(async () => ({
      json: async () => ({ ok: true, value: { workflow: { id: "a/b c" } } }),
    }));
    vi.stubGlobal("fetch", fetchMock);
    try {
      expect(await readNow("a/b c", "account 1")).toEqual({ id: "a/b c" });
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/user/workflows/a%2Fb%20c?emailAccountId=account%201",
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("the other things that happen at once", () => {
  it("reads again, and does not say it failed, when a switch gets no answer", async () => {
    server.sw.mockResolvedValue({
      data: { ok: false, problem: "unreachable" },
    });
    vi.stubGlobal("fetch", async () => ({
      json: async () => ({ ok: true, value: { workflow: { state: "off" } } }),
    }));
    mountWith();
    fireEvent.click(screen.getByText("off"));
    await waitFor(() => expect(server.sw).toHaveBeenCalled());
    expect(
      screen.queryByText("Couldn't reach Raven Elite. Try again."),
    ).toBeNull();
    vi.unstubAllGlobals();
  });

  it("says it failed when the re-read shows the switch did not happen", async () => {
    server.sw.mockResolvedValue({
      data: { ok: false, problem: "unreachable" },
    });
    vi.stubGlobal("fetch", async () => ({
      json: async () => ({ ok: true, value: { workflow: { state: "ready" } } }),
    }));
    mountWith();
    fireEvent.click(screen.getByText("off"));
    expect(
      await screen.findByText("Couldn't reach Raven Elite. Try again."),
    ).toBeTruthy();
    vi.unstubAllGlobals();
  });

  it("gives the switch an Undo that sets it back", async () => {
    mountWith(view("ready"));
    fireEvent.click(screen.getByText("off"));
    await screen.findByText("Switched off");
    fireEvent.click(await screen.findByText("Undo"));
    await waitFor(() =>
      expect(server.sw).toHaveBeenLastCalledWith({ id: "wf-1", on: true }),
    );
  });

  it("stop sharing: Undo shares again and says colleagues must switch it on again", async () => {
    mountWith();
    fireEvent.click(screen.getByText("unshare"));
    await screen.findByText(/Stopped sharing/);
    fireEvent.click(await screen.findByText("Undo"));
    expect(
      await screen.findByText(
        "Shared again. Colleagues have to switch it on again.",
      ),
    ).toBeTruthy();
    expect(server.share).toHaveBeenLastCalledWith({ id: "wf-1", shared: true });
  });

  it("going back: Undo restores the version it had", async () => {
    mountWith();
    fireEvent.click(screen.getByText("back"));
    await screen.findByText("Went back to version 1");
    expect(server.restore).toHaveBeenCalledWith({
      id: "wf-1",
      version: 1,
      from: 3,
    });
    fireEvent.click(await screen.findByText("Undo"));
    await waitFor(() =>
      expect(server.restore).toHaveBeenLastCalledWith({
        id: "wf-1",
        version: 3,
        from: 4,
      }),
    );
  });
});
