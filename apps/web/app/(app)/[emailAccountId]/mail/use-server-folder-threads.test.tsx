/** @vitest-environment jsdom */

import React from "react";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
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

function Probe({
  enabled = true,
  folder = "trash",
  accountIds = ["acc1"],
}: {
  enabled?: boolean;
  folder?: "trash" | "spam";
  accountIds?: string[];
}) {
  const state = useServerFolderThreads({
    accountIds,
    folder,
    enabled,
  });
  return (
    <div>
      <span>loading:{String(state.isLoading)}</span>
      <span>rows:{state.threads.map((thread) => thread.id).join(",")}</span>
      <span>more:{String(state.hasMore)}</span>
      <span>failed:{state.failedAccountIds.join(",")}</span>
      <span>error:{String(Boolean(state.error))}</span>
    </div>
  );
}

type Fetcher = (key: [string, string]) => Promise<unknown>;

function firstKey(fetcher: ReturnType<typeof vi.fn<Fetcher>>) {
  return fetcher.mock.calls.at(0)?.at(0) as [string, string] | undefined;
}

function renderProbe(fetcher: ReturnType<typeof vi.fn<Fetcher>>, props = {}) {
  return render(
    <SWRConfig
      value={{ provider: () => new Map(), fetcher, dedupingInterval: 0 }}
    >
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
});
