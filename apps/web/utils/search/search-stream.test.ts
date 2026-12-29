import { describe, expect, it, vi } from "vitest";
import type { SearchStreamLine } from "@/app/api/search/route";
import type {
  SearchItem,
  SearchSourceStatus,
} from "@/utils/search/search-everything";
import {
  applySearchStreamLine,
  brokenSearchStreamState,
  createNdjsonDecoder,
  createSearchStreamRunner,
  groupSearchItems,
  initialSearchStreamState,
  searchSourceNotice,
  sortSearchItemsNewestFirst,
} from "./search-stream";

function emailItem(
  id: string,
  overrides: Partial<SearchItem> = {},
): SearchItem {
  return {
    kind: "email",
    id,
    account: "work@example.com",
    accounts: ["work@example.com"],
    title: `Subject ${id}`,
    people: ["dana@example.com"],
    date: "2026-12-20T10:00:00.000Z",
    snippet: "A line of text",
    threadId: `thread-${id}`,
    open: {
      kind: "email",
      emailAccountId: "account-work",
      messageId: id,
      threadId: `thread-${id}`,
      locations: [
        {
          emailAccountId: "account-work",
          account: "work@example.com",
          messageId: id,
          threadId: `thread-${id}`,
        },
      ],
    },
    ...overrides,
  };
}

function chatItem(id: string): SearchItem {
  return {
    kind: "chat",
    id,
    account: "Slack",
    accounts: ["Slack"],
    title: "Project room",
    people: ["Priya"],
    date: "2026-12-21T10:00:00.000Z",
    snippet: "Marlow called.",
    threadId: `conversation-${id}`,
    open: {
      kind: "chat",
      emailAccountId: "account-work",
      provider: "SLACK",
      conversationId: `conversation-${id}`,
      messageId: id,
    },
  };
}

function sourceStatus(
  overrides: Partial<SearchSourceStatus> = {},
): SearchSourceStatus {
  return {
    id: "mail:account-work",
    kind: "mail",
    label: "work@example.com",
    emailAccountId: "account-work",
    state: "ok",
    count: 1,
    hasMore: false,
    ...overrides,
  };
}

function sourceLine(
  source: SearchSourceStatus,
  items: SearchItem[],
  merged: {
    id: string;
    accounts: string[];
    open: SearchItem["open"];
    snippet?: string;
  }[] = [],
  totals = { itemsSoFar: items.length, sourcesDone: 1, sourcesTotal: 3 },
): SearchStreamLine {
  return { type: "source", source, items, merged, totals };
}

const encoder = new TextEncoder();

describe("createNdjsonDecoder", () => {
  it("reads a line cut in the middle across two chunks", () => {
    const line = JSON.stringify(sourceLine(sourceStatus(), [emailItem("a")]));
    const decoder = createNdjsonDecoder();
    const cut = Math.floor(line.length / 2);
    expect(decoder.push(encoder.encode(line.slice(0, cut)))).toEqual([]);
    expect(decoder.push(encoder.encode(`${line.slice(cut)}\n`))).toEqual([
      line,
    ]);
  });

  it("reads a line cut inside an umlaut", () => {
    const line = JSON.stringify({ type: "note", text: "Grüße aus München" });
    const bytes = encoder.encode(`${line}\n`);
    // ü is two bytes (0xC3 0xBC); cut between them.
    const umlautIndex = bytes.indexOf(0xc3);
    expect(umlautIndex).toBeGreaterThan(0);
    const decoder = createNdjsonDecoder();
    expect(decoder.push(bytes.slice(0, umlautIndex + 1))).toEqual([]);
    const lines = decoder.push(bytes.slice(umlautIndex + 1));
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]).text).toBe("Grüße aus München");
  });

  it("keeps several lines and a trailing partial line in one chunk", () => {
    const decoder = createNdjsonDecoder();
    const first = JSON.stringify({ type: "a" });
    const second = JSON.stringify({ type: "b" });
    expect(
      decoder.push(encoder.encode(`${first}\n${second}\n{"type":`)),
    ).toEqual([first, second]);
    expect(decoder.push(encoder.encode('"c"}\n'))).toEqual(['{"type":"c"}']);
  });

  it("flushes a final line without a trailing newline", () => {
    const decoder = createNdjsonDecoder();
    expect(decoder.push(encoder.encode('{"type":"a"}'))).toEqual([]);
    expect(decoder.flush()).toEqual(['{"type":"a"}']);
    expect(decoder.flush()).toEqual([]);
  });
});

describe("applySearchStreamLine", () => {
  it("keeps rows in place while two more sources arrive", () => {
    let state = initialSearchStreamState();
    const a1 = emailItem("a1");
    const a2 = emailItem("a2");
    state = applySearchStreamLine(state, sourceLine(sourceStatus(), [a1, a2]));
    const b1 = chatItem("b1");
    state = applySearchStreamLine(
      state,
      sourceLine(
        sourceStatus({ id: "chats", kind: "chats", label: "Slack" }),
        [b1],
        [],
        { itemsSoFar: 3, sourcesDone: 2, sourcesTotal: 3 },
      ),
    );
    const c1 = emailItem("c1", { account: "home@example.com" });
    state = applySearchStreamLine(
      state,
      sourceLine(
        sourceStatus({ id: "mail:account-home", label: "home@example.com" }),
        [c1],
        [],
        { itemsSoFar: 4, sourcesDone: 3, sourcesTotal: 3 },
      ),
    );
    expect(state.items.map((item) => item.id)).toEqual([
      "a1",
      "a2",
      "b1",
      "c1",
    ]);
    expect(state.totals.sourcesDone).toBe(3);
    expect(state.totals.totalItems).toBe(4);
  });

  it("rows keep their place when live results arrive after the index", () => {
    let state = initialSearchStreamState();
    const i1 = emailItem("i1");
    const i2 = emailItem("i2");
    const indexStatus = sourceStatus({
      id: "index",
      kind: "index",
      label: "Index",
      emailAccountId: undefined,
      count: 2,
    });
    state = applySearchStreamLine(state, sourceLine(indexStatus, [i1, i2]));
    const l1 = emailItem("l1", { account: "home@example.com" });
    state = applySearchStreamLine(
      state,
      sourceLine(
        sourceStatus({ id: "mail:account-home", label: "home@example.com" }),
        [l1],
        [
          {
            id: "i1",
            accounts: ["work@example.com", "home@example.com"],
            open: i1.open,
          },
        ],
        { itemsSoFar: 3, sourcesDone: 2, sourcesTotal: 2 },
      ),
    );
    expect(state.items.map((item) => item.id)).toEqual(["i1", "i2", "l1"]);
    expect(state.items[0].accounts).toEqual([
      "work@example.com",
      "home@example.com",
    ]);
  });

  it("rows keep their place when the index arrives after live results", () => {
    let state = initialSearchStreamState();
    const l1 = emailItem("l1");
    const l2 = emailItem("l2");
    state = applySearchStreamLine(state, sourceLine(sourceStatus(), [l1, l2]));
    const i1 = emailItem("i1");
    state = applySearchStreamLine(
      state,
      sourceLine(
        sourceStatus({
          id: "index",
          kind: "index",
          label: "Index",
          emailAccountId: undefined,
        }),
        [i1],
        [
          {
            id: "l1",
            accounts: ["work@example.com"],
            open: l1.open,
          },
        ],
        { itemsSoFar: 3, sourcesDone: 2, sourcesTotal: 2 },
      ),
    );
    expect(state.items.map((item) => item.id)).toEqual(["l1", "l2", "i1"]);
  });

  it("applies a merged line to the right row without moving it", () => {
    let state = initialSearchStreamState();
    const a1 = emailItem("a1");
    const a2 = emailItem("a2");
    state = applySearchStreamLine(state, sourceLine(sourceStatus(), [a1, a2]));
    const mergedOpen: SearchItem["open"] = {
      kind: "email",
      emailAccountId: "account-work",
      messageId: "a1",
      threadId: "thread-a1",
      locations: [
        {
          emailAccountId: "account-work",
          account: "work@example.com",
          messageId: "a1",
          threadId: "thread-a1",
        },
        {
          emailAccountId: "account-home",
          account: "home@example.com",
          messageId: "a1-home",
          threadId: "thread-a1",
        },
      ],
    };
    state = applySearchStreamLine(
      state,
      sourceLine(
        sourceStatus({ id: "mail:account-home", label: "home@example.com" }),
        [],
        [
          {
            id: "a1",
            accounts: ["work@example.com", "home@example.com"],
            open: mergedOpen,
          },
        ],
        { itemsSoFar: 2, sourcesDone: 2, sourcesTotal: 3 },
      ),
    );
    expect(state.items.map((item) => item.id)).toEqual(["a1", "a2"]);
    expect(state.items[0].accounts).toEqual([
      "work@example.com",
      "home@example.com",
    ]);
    expect(state.items[0].open).toEqual(mergedOpen);
    expect(state.items[1].accounts).toEqual(["work@example.com"]);
  });

  it("a merge brings the live preview text to a row the index added without one", () => {
    let state = initialSearchStreamState();
    const a1 = { ...emailItem("a1"), snippet: "" };
    state = applySearchStreamLine(state, sourceLine(sourceStatus(), [a1]));
    state = applySearchStreamLine(
      state,
      sourceLine(
        sourceStatus(),
        [],
        [
          {
            id: "a1",
            accounts: a1.accounts,
            open: a1.open,
            snippet: "Lease ends in June",
          },
        ],
      ),
    );
    expect(state.items[0].snippet).toBe("Lease ends in June");
  });

  it("corrects counts on the final line without reordering rows", () => {
    let state = initialSearchStreamState();
    const a1 = emailItem("a1");
    const b1 = chatItem("b1");
    state = applySearchStreamLine(state, sourceLine(sourceStatus(), [a1]));
    state = applySearchStreamLine(
      state,
      sourceLine(
        sourceStatus({ id: "chats", kind: "chats", label: "Slack" }),
        [b1],
        [],
        { itemsSoFar: 2, sourcesDone: 2, sourcesTotal: 2 },
      ),
    );
    // The server's final list is sorted newest first, which would move b1 up.
    state = applySearchStreamLine(state, {
      type: "done",
      items: [b1, a1],
      sources: [
        sourceStatus({ count: 1 }),
        sourceStatus({ id: "chats", kind: "chats", label: "Slack", count: 1 }),
      ],
      totals: {
        totalItems: 2,
        sourcesTotal: 2,
        sourcesDone: 2,
        sourcesOk: 2,
        hasMore: false,
      },
    });
    expect(state.phase).toBe("done");
    expect(state.items.map((item) => item.id)).toEqual(["a1", "b1"]);
    expect(state.totals.totalItems).toBe(2);
    expect(state.totals.sourcesOk).toBe(2);
  });

  it("marks a done line with error as broken", () => {
    const state = applySearchStreamLine(initialSearchStreamState(), {
      type: "done",
      error: true,
      items: [],
      sources: [],
      totals: {
        totalItems: 0,
        sourcesTotal: 0,
        sourcesDone: 0,
        sourcesOk: 0,
        hasMore: false,
      },
    });
    expect(state.phase).toBe("broken");
  });
});

describe("searchSourceNotice", () => {
  it("has a notice for every failed state and none for ok or switched_off", () => {
    expect(searchSourceNotice(sourceStatus({ state: "slow" }))).toEqual({
      kind: "slow",
    });
    expect(searchSourceNotice(sourceStatus({ state: "link_expired" }))).toEqual(
      { kind: "link_expired" },
    );
    expect(
      searchSourceNotice(
        sourceStatus({ state: "busy", retryAfterSeconds: 30 }),
      ),
    ).toEqual({ kind: "busy", retryAfterSeconds: 30, retryAt: undefined });
    expect(searchSourceNotice(sourceStatus({ state: "error" }))).toEqual({
      kind: "error",
    });
    expect(searchSourceNotice(sourceStatus({ state: "ok" }))).toBeNull();
    expect(
      searchSourceNotice(sourceStatus({ state: "switched_off" })),
    ).toBeNull();
  });
});

describe("groupSearchItems and sortSearchItemsNewestFirst", () => {
  it("groups in the order Emails, Messages, Files, Events", () => {
    const groups = groupSearchItems([
      chatItem("b1"),
      emailItem("a1"),
      {
        ...emailItem("f1"),
        kind: "file",
        open: {
          kind: "file",
          emailAccountId: "account-work",
          fileId: "f1",
          source: "drive",
          url: null,
          folder: "Harbor lease",
        },
      },
      {
        ...emailItem("e1"),
        kind: "event",
        open: {
          kind: "event",
          emailAccountId: "account-work",
          url: null,
        },
      },
    ]);
    expect(groups.map((group) => group.kind)).toEqual([
      "email",
      "chat",
      "file",
      "event",
    ]);
    expect(groups.map((group) => group.items.length)).toEqual([1, 1, 1, 1]);
  });

  it("sorts newest first with undated rows last, stably", () => {
    const older = emailItem("older", { date: "2026-12-01T00:00:00.000Z" });
    const newer = emailItem("newer", { date: "2026-12-20T00:00:00.000Z" });
    const undatedA = emailItem("undated-a", { date: null });
    const undatedB = emailItem("undated-b", { date: null });
    expect(
      sortSearchItemsNewestFirst([older, undatedA, newer, undatedB]).map(
        (item) => item.id,
      ),
    ).toEqual(["newer", "older", "undated-a", "undated-b"]);
  });
});

function streamOf(chunks: string[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
}

function lineOf(line: SearchStreamLine): string {
  return `${JSON.stringify(line)}\n`;
}

async function settle() {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe("createSearchStreamRunner", () => {
  it("streams states and finishes done", async () => {
    const done: SearchStreamLine = {
      type: "done",
      items: [emailItem("a1")],
      sources: [sourceStatus()],
      totals: {
        totalItems: 1,
        sourcesTotal: 1,
        sourcesDone: 1,
        sourcesOk: 1,
        hasMore: false,
      },
    };
    const fetchImpl = vi.fn(async () =>
      Promise.resolve(
        new Response(
          streamOf([
            lineOf(sourceLine(sourceStatus(), [emailItem("a1")])),
            lineOf(done),
          ]),
          { status: 200 },
        ),
      ),
    );
    const runner = createSearchStreamRunner(
      fetchImpl as unknown as typeof fetch,
    );
    const states: string[] = [];
    runner.start("/api/search?text=lease", (state) => {
      states.push(state.phase);
      if (state.phase === "done") {
        expect(state.items.map((item) => item.id)).toEqual(["a1"]);
      }
    });
    await settle();
    expect(states[0]).toBe("running");
    expect(states.at(-1)).toBe("done");
  });

  it("a second search stops the first and late lines of the first change nothing", async () => {
    let firstController: ReadableStreamDefaultController<Uint8Array> | null =
      null;
    const signals: AbortSignal[] = [];
    const fetchImpl = vi.fn((url: string, init?: RequestInit) => {
      signals.push(init?.signal as AbortSignal);
      if (url.includes("first")) {
        return Promise.resolve(
          new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                firstController = controller;
                controller.enqueue(
                  encoder.encode(
                    lineOf(sourceLine(sourceStatus(), [emailItem("first")])),
                  ),
                );
              },
            }),
            { status: 200 },
          ),
        );
      }
      return Promise.resolve(
        new Response(
          streamOf([
            lineOf(sourceLine(sourceStatus(), [emailItem("second")])),
            lineOf({
              type: "done",
              items: [emailItem("second")],
              sources: [sourceStatus()],
              totals: {
                totalItems: 1,
                sourcesTotal: 1,
                sourcesDone: 1,
                sourcesOk: 1,
                hasMore: false,
              },
            }),
          ]),
          { status: 200 },
        ),
      );
    });
    const runner = createSearchStreamRunner(
      fetchImpl as unknown as typeof fetch,
    );
    const latest: { ids: string[]; phase: string } = { ids: [], phase: "" };
    const onState = (state: { items: SearchItem[]; phase: string }) => {
      latest.ids = state.items.map((item) => item.id);
      latest.phase = state.phase;
    };
    runner.start("/api/search?text=first", onState);
    await settle();
    expect(latest.ids).toEqual(["first"]);
    runner.start("/api/search?text=second", onState);
    await settle();
    expect(signals[0].aborted).toBe(true);
    expect(latest.ids).toEqual(["second"]);
    expect(latest.phase).toBe("done");
    // A late line of the aborted first run must change nothing.
    firstController?.enqueue(
      encoder.encode(lineOf(sourceLine(sourceStatus(), [emailItem("late")]))),
    );
    firstController?.close();
    await settle();
    expect(latest.ids).toEqual(["second"]);
    expect(latest.phase).toBe("done");
  });

  it("marks a stream that ends without a done line as broken", async () => {
    const fetchImpl = vi.fn(async () =>
      Promise.resolve(
        new Response(
          streamOf([lineOf(sourceLine(sourceStatus(), [emailItem("a1")]))]),
          { status: 200 },
        ),
      ),
    );
    const runner = createSearchStreamRunner(
      fetchImpl as unknown as typeof fetch,
    );
    let last = initialSearchStreamState();
    runner.start("/api/search?text=lease", (state) => {
      last = state;
    });
    await settle();
    expect(last.phase).toBe("broken");
    expect(last.items.map((item) => item.id)).toEqual(["a1"]);
  });

  it("reports the HTTP status when the request is rejected", async () => {
    const fetchImpl = vi.fn(async () =>
      Promise.resolve(new Response(null, { status: 401 })),
    );
    const runner = createSearchStreamRunner(
      fetchImpl as unknown as typeof fetch,
    );
    let last = initialSearchStreamState();
    runner.start("/api/search?text=lease", (state) => {
      last = state;
    });
    await settle();
    expect(last.phase).toBe("broken");
    expect(last.httpStatus).toBe(401);
  });

  it("marks a network failure as broken and ignores a skipped garbage line", async () => {
    const fetchImpl = vi
      .fn()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(
        new Response(
          streamOf([
            "not json\n",
            lineOf(sourceLine(sourceStatus(), [emailItem("a1")])),
            lineOf({
              type: "done",
              items: [emailItem("a1")],
              sources: [sourceStatus()],
              totals: {
                totalItems: 1,
                sourcesTotal: 1,
                sourcesDone: 1,
                sourcesOk: 1,
                hasMore: false,
              },
            }),
          ]),
          { status: 200 },
        ),
      );
    const runner = createSearchStreamRunner(
      fetchImpl as unknown as typeof fetch,
    );
    let last = initialSearchStreamState();
    runner.start("/api/search?text=lease", (state) => {
      last = state;
    });
    await settle();
    expect(last.phase).toBe("broken");
    runner.start("/api/search?text=lease", (state) => {
      last = state;
    });
    await settle();
    expect(last.phase).toBe("done");
    expect(last.items).toHaveLength(1);
  });

  it("brokenSearchStreamState keeps what already arrived", () => {
    const state = applySearchStreamLine(
      initialSearchStreamState(),
      sourceLine(sourceStatus(), [emailItem("a1")]),
    );
    const broken = brokenSearchStreamState(state);
    expect(broken.phase).toBe("broken");
    expect(broken.items).toHaveLength(1);
  });
});
