import { describe, expect, it } from "vitest";
import {
  mergeChats,
  mergeMeetings,
  mergeThreads,
  mergeWaiting,
} from "./today-merge";

const rules = { toReply: true, awaitingReply: true };
const waitingRow = (box: string, id: string, date: string) => ({
  threadId: id,
  emailAccountId: box,
  name: "Pat",
  subject: "s",
  snippet: "s",
  date,
  messageId: `${id}-m`,
  lateDays: null as number | null,
});

describe("reading one mailbox again", () => {
  it("waiting: replaces that mailbox's rows and notes, keeps the others", () => {
    const old = {
      rows: [
        waitingRow("a", "a1", "2026-12-20T10:00:00Z"),
        waitingRow("b", "b1", "2026-12-21T10:00:00Z"),
      ],
      failedAccountIds: ["b"],
      moreAccountIds: ["a"],
      rules,
    };
    const fresh = {
      rows: [waitingRow("b", "b2", "2026-12-22T10:00:00Z")],
      failedAccountIds: [],
      moreAccountIds: ["b"],
      rules: { toReply: false, awaitingReply: false },
    };
    const merged = mergeWaiting(old, fresh, "b");
    expect(merged.rows.map((row) => row.threadId)).toEqual(["b2", "a1"]);
    expect(merged.failedAccountIds).toEqual([]);
    expect(merged.moreAccountIds.sort()).toEqual(["a", "b"]);
    expect(merged.rules).toEqual(rules);
  });

  it("waiting: a mailbox that fails again stays named", () => {
    const old = {
      rows: [],
      failedAccountIds: ["b"],
      moreAccountIds: [],
      rules,
    };
    const merged = mergeWaiting(old, { ...old, failedAccountIds: ["b"] }, "b");
    expect(merged.failedAccountIds).toEqual(["b"]);
  });

  const thread = (box: string, id: string, at: number) =>
    ({
      id,
      account: { id: box },
      messages: [{ id: `${id}-m`, internalDate: String(at) }],
    }) as never;

  it("mail lists: swaps the mailbox's threads, newest first, clears its failure", () => {
    const old = {
      threads: [
        thread("a", "a1", 1_766_700_000_000),
        thread("b", "b-old", 1_766_700_300_000),
      ],
      labelsByAccount: { a: {} },
      nextPageToken: null,
      failedAccountIds: ["b"],
    };
    const fresh = {
      threads: [thread("b", "b-new", 1_766_700_200_000)],
      labelsByAccount: { b: {} },
      nextPageToken: null,
      failedAccountIds: [],
    };
    const merged = mergeThreads(old, fresh, "b");
    expect(merged.threads.map((item) => item.id)).toEqual(["b-new", "a1"]);
    expect(merged.failedAccountIds).toEqual([]);
    expect(Object.keys(merged.labelsByAccount).sort()).toEqual(["a", "b"]);
  });

  it("mail lists: the mailbox read again brings its newer continuation mark", () => {
    const empty = { threads: [], labelsByAccount: {}, failedAccountIds: [] };
    const merged = mergeThreads(
      { ...empty, nextPageToken: "old-mark" },
      { ...empty, nextPageToken: "new-mark" },
      "b",
    );
    expect(merged.nextPageToken).toBe("new-mark");
  });

  it("mail lists: a failed read keeps the old continuation mark, a good one with none clears it", () => {
    const empty = { threads: [], labelsByAccount: {} };
    const old = { ...empty, nextPageToken: "old-mark", failedAccountIds: [] };
    expect(
      mergeThreads(
        old,
        { ...empty, nextPageToken: null, failedAccountIds: ["b"] },
        "b",
      ).nextPageToken,
    ).toBe("old-mark");
    expect(
      mergeThreads(
        old,
        { ...empty, nextPageToken: null, failedAccountIds: [] },
        "b",
      ).nextPageToken,
    ).toBeNull();
  });

  it("waiting: late rows stay first after a mailbox is read again", () => {
    const old = {
      rows: [waitingRow("a", "a1", "2026-12-25T10:00:00Z")],
      failedAccountIds: [],
      moreAccountIds: [],
      rules,
    };
    const fresh = {
      ...old,
      rows: [
        { ...waitingRow("b", "b-late", "2026-12-10T10:00:00Z"), lateDays: 16 },
      ],
    };
    expect(
      mergeWaiting(old, fresh, "b").rows.map((row) => row.threadId),
    ).toEqual(["b-late", "a1"]);
  });

  it("meetings: swaps the calendar's events and clears its failure", () => {
    const event = (box: string, id: string) => ({
      id,
      emailAccountId: box,
      title: id,
      start: "2026-12-26T10:00:00.000Z",
      end: "2026-12-26T11:00:00.000Z",
      isAllDay: false,
    });
    const old = {
      events: [event("a", "x")],
      hasCalendar: true,
      someUnreadable: true,
      failedCalendars: [{ emailAccountId: "b", provider: "microsoft" }],
    };
    const fresh = {
      events: [event("b", "y")],
      hasCalendar: true,
      someUnreadable: false,
      failedCalendars: [],
    };
    const merged = mergeMeetings(old, fresh, "b");
    expect(merged.events.map((row) => row.id)).toEqual(["x", "y"]);
    expect(merged.someUnreadable).toBe(false);
    expect(merged.failedCalendars).toEqual([]);
  });

  it("chats: the count follows the mailbox read again", () => {
    const row = (box: string) => ({
      conversationId: box,
      emailAccountId: box,
      name: "n",
      text: "t",
      workspace: null,
      date: "2026-12-26T10:00:00.000Z",
    });
    const merged = mergeChats(
      {
        rows: [row("a")],
        total: 3,
        totalByAccount: { a: 1, b: 2 },
        failedAccountIds: ["b"],
      },
      {
        rows: [row("b")],
        total: 1,
        totalByAccount: { b: 1 },
        failedAccountIds: [],
      },
      "b",
    );
    expect(merged.total).toBe(2);
    expect(merged.failedAccountIds).toEqual([]);
  });
});
