import { describe, expect, it } from "vitest";
import {
  carriesCanWaitLabel,
  countNeedsAnswer,
  pickNewEmails,
  threadToRow,
} from "./today-rows";

function thread(id: string, labelIds: string[] = [], account = "box-a") {
  return {
    id,
    snippet: "first words",
    account: {
      id: account,
      email: `${account}@example.com`,
      name: null,
      image: null,
    },
    messages: [
      {
        id: `${id}-m`,
        snippet: "first words",
        subject: `Subject ${id}`,
        internalDate: String(Date.UTC(2026, 11, 26, 9)),
        labelIds,
        headers: {
          from: "Sam Example <sam@example.com>",
          to: "",
          subject: "",
          date: "",
        },
      },
    ],
  } as never;
}

const labelsByAccount = {
  "box-a": {
    n: { id: "n", name: "Newsletter" },
    c: { id: "c", name: "Cold Email" },
    r: { id: "r", name: "Receipt" },
    x: { id: "x", name: "Project X" },
  },
} as never;

describe("today rows", () => {
  it("opens the email in its own mailbox", () => {
    expect(threadToRow(thread("t1"), []).href).toBe("/box-a/mail?thread-id=t1");
    expect(threadToRow(thread("t1"), [])).toMatchObject({
      title: "Sam Example",
      subject: "Subject t1",
    });
  });

  it("sorts away mail that carries our labels, not other labels", () => {
    expect(carriesCanWaitLabel(thread("a", ["n"]), labelsByAccount)).toBe(true);
    expect(carriesCanWaitLabel(thread("a", ["c"]), labelsByAccount)).toBe(true);
    expect(carriesCanWaitLabel(thread("a", ["r"]), labelsByAccount)).toBe(true);
    expect(carriesCanWaitLabel(thread("a", ["x"]), labelsByAccount)).toBe(
      false,
    );
  });

  it("new emails: not shown above, not labelled, five at most, the rest counted", () => {
    const threads = [
      thread("above"),
      ...Array.from({ length: 8 }, (_, i) => thread(`n${i}`)),
      thread("news", ["n"]),
    ];
    const result = pickNewEmails({
      threads,
      labelsByAccount,
      shownElsewhere: new Set(["box-a:above"]),
      hasMore: false,
    });
    expect(result.shown.map((t) => t.id)).toEqual([
      "n0",
      "n1",
      "n2",
      "n3",
      "n4",
    ]);
    expect(result.canWait).toBe(4);
  });

  it("one, five, more than five", () => {
    expect(
      countNeedsAnswer({ emailRows: 0, hasMoreEmails: false, chatTotal: 0 }),
    ).toEqual({ more: false, count: 0 });
    expect(
      countNeedsAnswer({ emailRows: 1, hasMoreEmails: false, chatTotal: 0 }),
    ).toEqual({ more: false, count: 1 });
    expect(
      countNeedsAnswer({ emailRows: 3, hasMoreEmails: false, chatTotal: 2 }),
    ).toEqual({ more: false, count: 5 });
    expect(
      countNeedsAnswer({ emailRows: 5, hasMoreEmails: false, chatTotal: 1 }),
    ).toEqual({ more: true });
    expect(
      countNeedsAnswer({ emailRows: 5, hasMoreEmails: true, chatTotal: 0 }),
    ).toEqual({ more: true });
  });
});
