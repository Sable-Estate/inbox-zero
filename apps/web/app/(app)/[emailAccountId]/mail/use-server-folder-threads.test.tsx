/** @vitest-environment jsdom */

import React from "react";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { SWRConfig } from "swr";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useServerFolderThreads } from "./use-server-folder-threads";

(globalThis as { React?: typeof React }).React = React;

afterEach(cleanup);

function row(id: string, internalDate: string) {
  return {
    id,
    messageIds: [`${id}-m`],
    snippet: "",
    plans: [],
    messages: [
      {
        id: `${id}-m`,
        threadId: id,
        snippet: "",
        subject: `Subject ${id}`,
        date: "",
        internalDate,
        labelIds: ["TRASH"],
        headers: { from: "a@example.test", to: "b@example.test", date: "" },
      },
    ],
  };
}

let latest: ReturnType<typeof useServerFolderThreads> | undefined;

function Probe({
  enabled = true,
  folder = "trash",
  accountIds = ["acc1"],
  tagMessageIds,
}: {
  enabled?: boolean;
  folder?: "trash" | "spam";
  accountIds?: string[];
  tagMessageIds?: string[];
}) {
  const state = useServerFolderThreads({
    accountIds,
    folder,
    enabled,
    tagMessageIds,
  });
  latest = state;
  return (
    <div>
      <span>loading:{String(state.isLoading)}</span>
      <span>rows:{state.threads.map((thread) => thread.id).join(",")}</span>
      <span>more:{String(state.hasMore)}</span>
      <span>failed:{state.failedAccountIds.join(",")}</span>
      <span>error:{String(Boolean(state.error))}</span>
      <span>problem:{state.listProblem ?? "none"}</span>
      <span>loadingMore:{String(state.isLoadingMore)}</span>
    </div>
  );
}

type Fetcher = (key: [string, string]) => Promise<unknown>;

function firstKey(fetcher: ReturnType<typeof vi.fn<Fetcher>>) {
  return fetcher.mock.calls.at(0)?.at(0) as [string, string] | undefined;
}

function renderProbe(
  fetcher: ReturnType<typeof vi.fn<Fetcher>>,
  props = {},
  cache = new Map(),
) {
  return render(
    <SWRConfig value={{ provider: () => cache, fetcher, dedupingInterval: 0 }}>
      <Probe {...props} />
    </SWRConfig>,
  );
}

describe("useServerFolderThreads", () => {
  it("asks the server for the folder and is loading until it answers", async () => {
    let answer: (value: unknown) => void = () => {};
    const fetcher = vi.fn(() => new Promise((resolve) => (answer = resolve)));
    renderProbe(fetcher);
    expect(screen.getByText("loading:true")).toBeTruthy();
    expect(screen.getByText("rows:")).toBeTruthy();
    expect(firstKey(fetcher)?.[0]).toContain("type=trash");
    expect(firstKey(fetcher)?.[1]).toBe("acc1");

    answer({ threads: [row("t1", "1000")], nextPageToken: "next" });
    await waitFor(() => screen.getByText("loading:false"));
    expect(screen.getByText("rows:t1")).toBeTruthy();
    expect(screen.getByText("more:true")).toBeTruthy();
  });

  it("asks for spam when the folder is spam and not at all when disabled", () => {
    const fetcher = vi.fn<Fetcher>(() => new Promise(() => {}));
    renderProbe(fetcher, { enabled: false });
    expect(fetcher).not.toHaveBeenCalled();
    cleanup();
    renderProbe(fetcher, { folder: "spam" });
    expect(firstKey(fetcher)?.[0]).toContain("type=spam");
  });

  it("shows the mailboxes that answered and names the one that didn't", async () => {
    const fetcher = vi.fn<Fetcher>(async ([, accountId]) => {
      if (accountId === "bad") throw new Error("down");
      return { threads: [row("t1", "1000")] };
    });
    renderProbe(fetcher, { accountIds: ["acc1", "bad"] });
    await waitFor(() => screen.getByText("loading:false"));
    expect(screen.getByText("rows:t1")).toBeTruthy();
    expect(screen.getByText("failed:bad")).toBeTruthy();
    expect(screen.getByText("error:false")).toBeTruthy();
  });

  it("is an error when no mailbox answered", async () => {
    const fetcher = vi.fn<Fetcher>(async () => {
      throw new Error("down");
    });
    renderProbe(fetcher, { accountIds: ["acc1", "bad"] });
    await waitFor(() => screen.getByText("error:true"));
    expect(screen.getByText("rows:")).toBeTruthy();
  });

  it("drops rows that were acted on and brings them back on undo", async () => {
    const fetcher = vi.fn<Fetcher>(async () => ({
      threads: [row("t1", "2000"), row("t2", "1000")],
    }));
    renderProbe(fetcher);
    await waitFor(() => screen.getByText("rows:t1,t2"));
    act(() => latest?.removeRows(["t1"]));
    expect(screen.getByText("rows:t2")).toBeTruthy();
    act(() => latest?.restoreRows(["t1"]));
    expect(screen.getByText("rows:t1,t2")).toBeTruthy();
  });

  it("asks the server again when the folder is opened again", async () => {
    const cache = new Map();
    const first = vi.fn<Fetcher>(async () => ({
      threads: [row("t1", "1000")],
    }));
    const view = renderProbe(first, {}, cache);
    await waitFor(() => screen.getByText("rows:t1"));
    view.unmount();

    const second = vi.fn<Fetcher>(async () => ({ threads: [] }));
    renderProbe(second, {}, cache);
    await waitFor(() => expect(second).toHaveBeenCalled());
    await waitFor(() => screen.getByText("rows:"));
    expect(screen.getByText("loading:false")).toBeTruthy();
  });

  it("is loading, not empty, while the mailboxes are not known yet", () => {
    const fetcher = vi.fn<Fetcher>(async () => ({ threads: [] }));
    renderProbe(fetcher, { accountIds: [] });
    expect(screen.getByText("loading:true")).toBeTruthy();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("lists only the mail that carries the chosen tag", async () => {
    const fetcher = vi.fn<Fetcher>(async () => ({
      threads: [row("t1", "2000"), row("t2", "1000")],
    }));
    renderProbe(fetcher, { tagMessageIds: ["t2-m"] });
    await waitFor(() => screen.getByText("rows:t2"));
  });

  it("keeps the rows it has when a later page fails", async () => {
    const fetcher = vi.fn<Fetcher>(async ([url]) => {
      if (url.includes("nextPageToken=next")) throw new Error("rate limited");
      return { threads: [row("t1", "1000")], nextPageToken: "next" };
    });
    renderProbe(fetcher);
    await waitFor(() => screen.getByText("rows:t1"));
    act(() => latest?.loadMore());
    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
    await waitFor(() => screen.getByText("loading:false"));
    expect(screen.getByText("rows:t1")).toBeTruthy();
    expect(screen.getByText("error:false")).toBeTruthy();
    expect(screen.getByText("problem:more")).toBeTruthy();
    expect(screen.getByText("loadingMore:false")).toBeTruthy();
  });

  it("says the list could not be renewed when a refresh fails after rows were shown", async () => {
    let fail = false;
    const fetcher = vi.fn<Fetcher>(async () => {
      if (fail) throw new Error("offline");
      return { threads: [row("t1", "1000")] };
    });
    renderProbe(fetcher);
    await waitFor(() => screen.getByText("rows:t1"));
    expect(screen.getByText("problem:none")).toBeTruthy();
    fail = true;
    await act(async () => {
      await latest?.refetch();
    });
    await waitFor(() => screen.getByText("problem:stale"));
    expect(screen.getByText("rows:t1")).toBeTruthy();
  });

  it("clears the problem once a retry works", async () => {
    let fail = true;
    const fetcher = vi.fn<Fetcher>(async ([url]) => {
      if (fail && url.includes("nextPageToken=next"))
        throw new Error("rate limited");
      return { threads: [row("t1", "1000")], nextPageToken: "next" };
    });
    renderProbe(fetcher);
    await waitFor(() => screen.getByText("rows:t1"));
    act(() => latest?.loadMore());
    await waitFor(() => screen.getByText("problem:more"));
    fail = false;
    await act(async () => {
      await latest?.refetch();
    });
    await waitFor(() => screen.getByText("problem:none"));
  });
});
