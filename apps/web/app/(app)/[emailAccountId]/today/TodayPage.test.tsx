/** @vitest-environment jsdom */

import type React from "react";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "@lingui/react";
import { i18n } from "@lingui/core";
import { TodayPage } from "./TodayPage";

const waitingActions = vi.hoisted(() => ({
  finish: vi.fn(),
  followUp: vi.fn(),
  busy: [] as string[],
}));
const hooks = vi.hoisted(() => ({
  needs: vi.fn(),
  chats: vi.fn(),
  waiting: vi.fn(),
  meetings: vi.fn(),
  fresh: vi.fn(),
}));

vi.mock("./use-today-data", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./use-today-data")>()),
  useNeedsAnswerEmails: hooks.needs,
  useUnansweredChats: hooks.chats,
  useWaiting: hooks.waiting,
  useMeetings: hooks.meetings,
  useNewEmails: hooks.fresh,
  useNowOnReturn: () => new Date(),
}));
vi.mock("./use-scheduled-answer-failures", () => ({
  useScheduledAnswerFailures: () => undefined,
}));
vi.mock("./use-waiting-actions", () => ({
  useWaitingActions: () => waitingActions,
}));
vi.mock("next/link", () => ({
  default: ({ children, ...props }: React.ComponentProps<"a">) => (
    <a {...props}>{children}</a>
  ),
}));
vi.mock("@/providers/EmailAccountProvider", () => ({
  useAccount: () => ({ emailAccountId: "box-a" }),
}));
const accountState = vi.hoisted(() => ({
  homeLost: false,
  loading: false,
  error: undefined as Error | undefined,
  refresh: vi.fn(),
}));
vi.mock("@/hooks/useAccounts", () => ({
  useAccounts: () => ({
    error: accountState.error,
    mutate: accountState.refresh,
    data: accountState.loading
      ? undefined
      : {
          emailAccounts: [
            {
              id: "box-a",
              email: "a@example.com",
              mailboxName: "Work",
              mailboxColor: "blue",
              account: { disconnectedAt: null },
            },
            {
              id: "box-b",
              email: "b@example.com",
              mailboxName: "Home",
              mailboxColor: "green",
              includeInAllAccounts: true,
              account: {
                disconnectedAt: accountState.homeLost
                  ? "2026-12-20T00:00:00Z"
                  : null,
              },
            },
          ],
        },
  }),
}));

const ok = (data: unknown) => ({
  data,
  isLoading: false,
  error: undefined,
  mutate: vi.fn(),
});
const loading = () => ({
  data: undefined,
  isLoading: true,
  error: undefined,
  mutate: vi.fn(),
});
const failed = () => ({
  data: undefined,
  isLoading: false,
  error: new Error("x"),
  mutate: vi.fn(),
});

function thread(id: string, account = "box-a", at = Date.now()) {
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
        internalDate: String(at),
        labelIds: [],
        headers: {
          from: "Sam Example <sam@example.com>",
          to: "",
          subject: "",
          date: "",
        },
      },
    ],
  };
}

const threads = (n: number) => ({
  threads: Array.from({ length: n }, (_, i) => thread(`t${i}`)),
  labelsByAccount: {},
  nextPageToken: null,
  failedAccountIds: [],
});
const rulesOn = { toReply: true, awaitingReply: true };
const meetingsOk = (events: unknown[] = [], extra = {}) =>
  ok({ events, hasCalendar: true, someUnreadable: false, ...extra });

function renderPage() {
  return render(
    <I18nProvider i18n={i18n}>
      <TodayPage />
    </I18nProvider>,
  );
}

beforeEach(() => {
  accountState.homeLost = false;
  accountState.loading = false;
  accountState.error = undefined;
  accountState.refresh.mockClear();
  i18n.loadAndActivate({ locale: "en", messages: {} });
  hooks.needs.mockReturnValue(ok(threads(0)));
  hooks.chats.mockReturnValue(ok(undefined));
  hooks.waiting.mockReturnValue(
    ok({ rows: [], failedAccountIds: [], moreAccountIds: [], rules: rulesOn }),
  );
  hooks.meetings.mockReturnValue(meetingsOk());
  hooks.fresh.mockReturnValue(ok(threads(0)));
});
afterEach(cleanup);

const waitingRow = (id: string, extra = {}) => ({
  threadId: id,
  emailAccountId: "box-a",
  name: "Pat Example",
  subject: `Subject ${id}`,
  snippet: "words",
  date: "2026-12-20T10:00:00Z",
  messageId: `${id}-m`,
  lateDays: null as number | null,
  ...extra,
});

describe("late rows in Waiting on others", () => {
  const showWaiting = (rows: unknown[]) =>
    hooks.waiting.mockReturnValue(
      ok({ rows, failedAccountIds: [], moreAccountIds: [], rules: rulesOn }),
    );
  const block = () => screen.getByRole("region", { name: "Waiting on others" });

  it("says how long a late email has waited, with the real number", () => {
    hooks.needs.mockReturnValue(ok(threads(0)));
    showWaiting([
      waitingRow("a", { lateDays: 4 }),
      waitingRow("b", { lateDays: 1 }),
    ]);
    renderPage();
    expect(within(block()).getByText("No reply after 4 days")).toBeTruthy();
    expect(within(block()).getByText("No reply after 1 day")).toBeTruthy();
  });

  it("gives a row that is not late neither a note nor buttons", () => {
    hooks.needs.mockReturnValue(ok(threads(0)));
    showWaiting([waitingRow("a")]);
    renderPage();
    expect(within(block()).queryByText(/No reply after/)).toBeNull();
    expect(within(block()).queryByRole("button")).toBeNull();
  });

  it("offers Done and Follow up on a late row, named for the person", () => {
    hooks.needs.mockReturnValue(ok(threads(0)));
    showWaiting([waitingRow("a", { lateDays: 4 })]);
    renderPage();
    fireEvent.click(
      within(block()).getByRole("button", { name: "Done with Pat Example" }),
    );
    expect(waitingActions.finish).toHaveBeenCalledWith({
      emailAccountId: "box-a",
      threadId: "a",
      messageId: "a-m",
    });
    fireEvent.click(
      within(block()).getByRole("button", {
        name: "Follow up with Pat Example",
      }),
    );
    expect(waitingActions.followUp).toHaveBeenCalledTimes(1);
  });

  it("sends the person to the other mailbox's Today for a follow-up there", () => {
    hooks.needs.mockReturnValue(ok(threads(0)));
    showWaiting([waitingRow("a", { lateDays: 4, emailAccountId: "box-b" })]);
    renderPage();
    const link = within(block()).getByRole("link", {
      name: "Follow up with Pat Example",
    });
    expect(link.getAttribute("href")).toBe("/box-b/today");
  });
});

describe("Today page", () => {
  it("one, five, more than five", () => {
    hooks.needs.mockReturnValue(ok(threads(0)));
    renderPage();
    expect(screen.getByText("Nothing needs you right now.")).toBeTruthy();
    cleanup();

    hooks.needs.mockReturnValue(ok(threads(1)));
    renderPage();
    expect(screen.getByText("One thing needs you today.")).toBeTruthy();
    cleanup();

    hooks.needs.mockReturnValue(ok(threads(5)));
    renderPage();
    expect(screen.getByText("Five things need you today.")).toBeTruthy();
    cleanup();

    hooks.needs.mockReturnValue(ok({ ...threads(5), nextPageToken: "more" }));
    renderPage();
    expect(
      screen.getByText("More than five things need you today."),
    ).toBeTruthy();
  });

  it("says nothing about a count until the rows have loaded", () => {
    hooks.needs.mockReturnValue(loading());
    renderPage();
    expect(screen.queryByText(/need you|Nothing needs/)).toBeNull();
  });

  it("no rule switched on: says so, doesn't say all answered", () => {
    hooks.waiting.mockReturnValue(
      ok({
        rows: [],
        failedAccountIds: [],
        moreAccountIds: [],
        rules: { toReply: false, awaitingReply: false },
      }),
    );
    renderPage();
    expect(
      screen.getAllByText("Raven Elite can find emails that wait for you."),
    ).toHaveLength(2);
    expect(
      screen.queryByText("Nothing is waiting for your answer."),
    ).toBeNull();
    const links = screen.getAllByRole("link", {
      name: "Open Rules and assistant",
    });
    expect(links[0].getAttribute("href")).toBe("/box-a/automation");
  });

  it("an empty list is one friendly line when the rule is on", () => {
    renderPage();
    expect(
      screen.getByText("Nothing is waiting for your answer."),
    ).toBeTruthy();
    expect(screen.getByText("You aren't waiting on anyone.")).toBeTruthy();
    expect(screen.getByText("No meetings today.")).toBeTruthy();
  });

  it("one calendar and one mailbox fail: the rest shows", () => {
    hooks.waiting.mockReturnValue(failed());
    hooks.needs.mockReturnValue(
      ok({ ...threads(2), failedAccountIds: ["box-b"] }),
    );
    hooks.meetings.mockReturnValue(meetingsOk([], { someUnreadable: true }));
    renderPage();
    expect(screen.getByText(/Couldn't read Home/)).toBeTruthy();
    expect(screen.getByText("One calendar couldn't be read.")).toBeTruthy();
    expect(screen.getAllByText(/Subject t/)).toHaveLength(2);
    const waiting = screen.getByRole("region", { name: "Waiting on others" });
    expect(
      within(waiting).getByRole("button", { name: "Try again" }),
    ).toBeTruthy();
  });

  it("no calendar linked: says how to link one", () => {
    hooks.meetings.mockReturnValue(
      ok({ events: [], hasCalendar: false, someUnreadable: false }),
    );
    renderPage();
    const link = screen.getByRole("link", {
      name: "Link a calendar to see your meetings",
    });
    expect(link.getAttribute("href")).toBe("/box-a/calendars");
    expect(screen.queryByRole("heading", { name: "Coming up" })).toBeNull();
  });

  it("a javascript: link is no link, an https one opens in a new tab", () => {
    const start = new Date(Date.now() + 3_600_000).toISOString();
    const end = new Date(Date.now() + 7_200_000).toISOString();
    hooks.meetings.mockReturnValue(
      meetingsOk([
        {
          id: "e1",
          emailAccountId: "box-a",
          title: "Planning",
          start,
          end,
          isAllDay: false,
          url: "https://calendar.example.com/e1",
          joinUrl: "https://meet.example.com/r",
        },
      ]),
    );
    renderPage();
    const row = screen.getByRole("link", { name: /Planning/ });
    expect(row.getAttribute("href")).toBe("https://calendar.example.com/e1");
    expect(row.getAttribute("target")).toBe("_blank");
    expect(row.getAttribute("rel")).toContain("noopener");
    expect(
      screen.getByRole("link", { name: "Join" }).getAttribute("href"),
    ).toBe("https://meet.example.com/r");
    for (const a of screen.getAllByRole("link")) {
      expect(a.getAttribute("href")).not.toMatch(/^javascript:/i);
    }
  });

  it("a running meeting says Now, an all-day one has no time", () => {
    const start = new Date(Date.now() - 600_000).toISOString();
    const end = new Date(Date.now() + 600_000).toISOString();
    const today = new Date();
    const d = (n: number) => {
      const x = new Date(
        today.getFullYear(),
        today.getMonth(),
        today.getDate() + n,
      );
      return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, "0")}-${String(x.getDate()).padStart(2, "0")}`;
    };
    hooks.meetings.mockReturnValue(
      meetingsOk([
        {
          id: "h",
          emailAccountId: "box-a",
          title: "Holiday",
          start: today.toISOString(),
          end: today.toISOString(),
          isAllDay: true,
          allDayStart: d(0),
          allDayEnd: d(1),
        },
        {
          id: "r",
          emailAccountId: "box-a",
          title: "Standup",
          start,
          end,
          isAllDay: false,
          url: "https://calendar.example.com/r",
        },
      ]),
    );
    renderPage();
    const rows = within(
      screen.getByRole("region", { name: "Today" }),
    ).getAllByRole("listitem");
    expect(rows[0].textContent).toContain("Holiday");
    expect(rows[0].textContent).not.toMatch(/\d:\d\d/);
    expect(rows[1].textContent).toContain("Now");
  });

  it("phone and keyboard: one column, 44px rows, room for the round button, order of headings and rows", () => {
    hooks.needs.mockReturnValue(ok(threads(2)));
    hooks.fresh.mockReturnValue(ok(threads(0)));
    const { container } = renderPage();
    const main = container.querySelector("main");
    expect(main?.className).toContain("max-w-2xl");
    expect(main?.className).toContain("pb-40");
    expect(screen.getByRole("heading", { level: 1 })).toBeTruthy();
    expect(
      screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent),
    ).toEqual([
      "Needs an answer",
      "Waiting on others",
      "Today",
      "Coming up",
      "New emails",
    ]);
    // Whole row is the link: the link fills the row and is at least 44px (min-h-11).
    const first = screen.getAllByRole("listitem")[0];
    const link = within(first).getByRole("link");
    expect(link.className).toContain("min-h-11");
    expect(link.className).toContain("focus-visible:ring-2");
    expect(link.getAttribute("tabindex")).toBeNull();
    expect(link.getAttribute("href")).toBe("/box-a/mail?thread-id=t0");
    // Tab order is document order: no positive tabindex anywhere.
    expect(
      container.querySelector(
        "[tabindex]:not([tabindex='0']):not([tabindex='-1'])",
      ),
    ).toBeNull();
    expect(within(first).getByText("Work")).toBeTruthy();
  });

  it("chat rows come after emails and open the chat in its own mailbox", () => {
    // The page lists the newest first, so both times are fixed: the email is
    // the later one and the chat the earlier.
    hooks.needs.mockReturnValue(
      ok({
        ...threads(1),
        threads: [thread("t0", "box-a", Date.parse("2026-12-01T10:00:00Z"))],
      }),
    );
    hooks.chats.mockReturnValue(
      ok({
        rows: [
          {
            conversationId: "c9",
            emailAccountId: "box-b",
            name: "Pat",
            text: "ping",
            workspace: "Team",
            date: "2026-12-01T09:00:00.000Z",
          },
        ],
        total: 1,
        failedAccountIds: [],
      }),
    );
    renderPage();
    const needs = screen.getByRole("region", { name: "Needs an answer" });
    const links = within(needs).getAllByRole("link");
    expect(links[1].getAttribute("href")).toBe(
      "/box-b/mail/chats?conversationId=c9",
    );
    expect(screen.getByText("Two things need you today.")).toBeTruthy();
  });

  it("closes with the count of mail that can wait", () => {
    hooks.fresh.mockReturnValue(
      ok({
        threads: [
          ...Array.from({ length: 5 }, (_, i) => thread(`n${i}`)),
          ...Array.from({ length: 12 }, (_, i) => thread(`w${i}`)),
        ],
        labelsByAccount: {},
        nextPageToken: null,
        failedAccountIds: [],
      }),
    );
    renderPage();
    const link = screen.getByRole("link", {
      name: "12 other emails can wait. See them",
    });
    expect(link.getAttribute("href")).toBe("/box-a/mail?accountScope=all");
  });

  it("never says 'More than N other emails' when the count is only a floor", () => {
    hooks.fresh.mockReturnValue(
      ok({
        threads: [
          ...Array.from({ length: 5 }, (_, i) => thread(`n${i}`)),
          ...Array.from({ length: 2 }, (_, i) => thread(`w${i}`)),
        ],
        labelsByAccount: {},
        nextPageToken: "more",
        failedAccountIds: [],
      }),
    );
    renderPage();
    expect(screen.queryByText(/More than \d+ other emails/)).toBeNull();
    const link = screen.getByRole("link", {
      name: "Other emails can wait. See them",
    });
    expect(link.getAttribute("href")).toBe("/box-a/mail?accountScope=all");
  });

  it("a failing mailbox with an open page token is not 'more than five'", () => {
    hooks.needs.mockReturnValue(
      ok({ ...threads(0), nextPageToken: "open", failedAccountIds: ["box-b"] }),
    );
    renderPage();
    expect(screen.queryByText(/need you|Nothing needs/)).toBeNull();
    expect(
      screen.queryByText("Nothing is waiting for your answer."),
    ).toBeNull();
    expect(screen.getByText(/Couldn't read Home/)).toBeTruthy();
  });

  it("rules unknown because the waiting read failed: no all-clear, a retry", () => {
    hooks.waiting.mockReturnValue(failed());
    renderPage();
    expect(screen.queryByText("Nothing needs you right now.")).toBeNull();
    expect(
      screen.queryByText("Nothing is waiting for your answer."),
    ).toBeNull();
    const needs = screen.getByRole("region", { name: "Needs an answer" });
    expect(
      within(needs).getByRole("button", { name: "Try again" }),
    ).toBeTruthy();
  });

  it("an unreadable calendar is not followed by 'No meetings today.'", () => {
    hooks.meetings.mockReturnValue(meetingsOk([], { someUnreadable: true }));
    renderPage();
    expect(screen.getByText("One calendar couldn't be read.")).toBeTruthy();
    expect(screen.queryByText("No meetings today.")).toBeNull();
    expect(screen.queryByText("Nothing in the next week.")).toBeNull();
  });

  it("a failed mailbox is not followed by 'You aren't waiting on anyone.'", () => {
    hooks.waiting.mockReturnValue(
      ok({
        rows: [],
        failedAccountIds: ["box-b"],
        moreAccountIds: [],
        rules: rulesOn,
      }),
    );
    renderPage();
    expect(screen.queryByText("You aren't waiting on anyone.")).toBeNull();
  });

  it("failed chats are named and do not read as all clear", () => {
    hooks.chats.mockReturnValue(
      ok({ rows: [], total: 0, failedAccountIds: ["box-b"] }),
    );
    renderPage();
    expect(screen.getByText(/Couldn't read Home/)).toBeTruthy();
    expect(screen.queryByText("Nothing needs you right now.")).toBeNull();
  });

  it("a newer chat is shown even when five emails fill the block", () => {
    hooks.needs.mockReturnValue(ok(threads(5)));
    hooks.chats.mockReturnValue(
      ok({
        rows: [
          {
            conversationId: "c1",
            emailAccountId: "box-a",
            name: "Pat",
            text: "ping",
            workspace: null,
            date: new Date(Date.now() + 60_000).toISOString(),
          },
        ],
        total: 1,
        failedAccountIds: [],
      }),
    );
    renderPage();
    const needs = screen.getByRole("region", { name: "Needs an answer" });
    expect(within(needs).getAllByRole("listitem")).toHaveLength(5);
    expect(
      within(needs).getAllByRole("link")[0].getAttribute("href"),
    ).toContain("chats?conversationId=c1");
  });

  it("a meeting without an https link is plain text, not a link", () => {
    const start = new Date(Date.now() + 3_600_000).toISOString();
    const end = new Date(Date.now() + 7_200_000).toISOString();
    hooks.meetings.mockReturnValue(
      meetingsOk([
        {
          id: "e1",
          emailAccountId: "box-a",
          title: "Planning",
          start,
          end,
          isAllDay: false,
        },
      ]),
    );
    renderPage();
    expect(screen.queryByRole("link", { name: /Planning/ })).toBeNull();
    expect(screen.getByText("Planning")).toBeTruthy();
  });

  it("a mailbox that lost its access is named and nothing is called all clear", () => {
    accountState.homeLost = true;
    renderPage();
    expect(screen.getByText(/Couldn't read Home/)).toBeTruthy();
    expect(screen.queryByText("Nothing needs you right now.")).toBeNull();
    expect(
      screen.queryByText("Nothing is waiting for your answer."),
    ).toBeNull();
    expect(screen.queryByText("You aren't waiting on anyone.")).toBeNull();
    expect(screen.queryByText("No meetings today.")).toBeNull();
    expect(screen.queryByText("No new emails.")).toBeNull();
  });

  it("an email cut from Needs an answer is not lost: it can show under New emails", () => {
    hooks.needs.mockReturnValue(ok(threads(5)));
    hooks.chats.mockReturnValue(
      ok({
        rows: [
          {
            conversationId: "c1",
            emailAccountId: "box-a",
            name: "Pat",
            text: "ping",
            workspace: null,
            date: new Date(Date.now() + 60_000).toISOString(),
          },
        ],
        total: 1,
        failedAccountIds: [],
      }),
    );
    hooks.fresh.mockReturnValue(ok(threads(5)));
    renderPage();
    const fresh = screen.getByRole("region", { name: "New emails" });
    // t0 was cut (the chat is newer than the mails), so it is still shown here.
    expect(
      within(fresh).getAllByRole("listitem").length,
    ).toBeGreaterThanOrEqual(1);
  });

  it("until the list of mailboxes is known, nothing is called all clear", () => {
    accountState.loading = true;
    renderPage();
    expect(screen.queryByText("Nothing needs you right now.")).toBeNull();
    expect(
      screen.queryByText("Nothing is waiting for your answer."),
    ).toBeNull();
    expect(screen.queryByText("You aren't waiting on anyone.")).toBeNull();
    expect(screen.queryByText("No new emails.")).toBeNull();
    accountState.error = new Error("x");
    cleanup();
    renderPage();
    expect(
      screen.queryByText("Nothing is waiting for your answer."),
    ).toBeNull();
  });

  it("does not read the list of mailboxes again at every return", () => {
    renderPage();
    expect(accountState.refresh).not.toHaveBeenCalled();
  });
});
