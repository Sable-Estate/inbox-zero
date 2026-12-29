/** @vitest-environment jsdom */

import type React from "react";
import type { ReactNode } from "react";
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  within,
} from "@testing-library/react";
import { SWRConfig } from "swr";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "@lingui/react";
import { i18n } from "@lingui/core";
import { TodayPage } from "./TodayPage";
import { TodayRow } from "./TodayRow";
import type * as realData from "./use-today-data";
import {
  clearAnsweredThreads,
  markThreadAnswered,
} from "@/store/answered-threads";

const hooks = vi.hoisted(() => ({
  needs: vi.fn(),
  waiting: vi.fn(),
  meetings: vi.fn(),
  fresh: vi.fn(),
}));

vi.mock("./use-today-data", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./use-today-data")>()),
  useNeedsAnswerEmails: hooks.needs,
  useUnansweredChats: () => ({ data: undefined, isLoading: false }),
  useWaiting: hooks.waiting,
  useMeetings: hooks.meetings,
  useNewEmails: hooks.fresh,
  useNowOnReturn: () => new Date(),
}));
vi.mock("@/hooks/useFeatureFlags", () => ({ useChatReadEnabled: () => false }));
vi.mock("./use-scheduled-answer-failures", () => ({
  useScheduledAnswerFailures: () => undefined,
}));
vi.mock("./use-waiting-actions", () => ({
  useWaitingActions: () => ({ finish: vi.fn(), followUp: vi.fn(), busy: [] }),
}));
vi.mock("next/link", () => ({
  default: ({ children, ...props }: React.ComponentProps<"a">) => (
    <a {...props}>{children}</a>
  ),
}));
vi.mock("@/providers/EmailAccountProvider", () => ({
  useAccount: () => ({ emailAccountId: "box-a" }),
}));
vi.mock("@/hooks/useAccounts", () => ({
  useAccounts: () => ({
    error: undefined,
    mutate: vi.fn(),
    data: {
      emailAccounts: [
        {
          id: "box-a",
          email: "a@example.com",
          mailboxName: "Work",
          mailboxColor: "blue",
          includeInAllAccounts: true,
          account: { disconnectedAt: null },
        },
        {
          id: "box-b",
          email: "b@example.com",
          mailboxName: "Home",
          mailboxColor: "green",
          includeInAllAccounts: true,
          account: { disconnectedAt: null },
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
const INCOMING = 1_766_700_000_000;
const thread = (id: string) => ({
  id,
  snippet: "first words",
  account: { id: "box-a", email: "a@example.com", name: null, image: null },
  messages: [
    {
      id: `${id}-m`,
      snippet: "first words",
      subject: `Subject ${id}`,
      internalDate: String(INCOMING),
      labelIds: [] as string[],
      headers: { from: "Sam <sam@example.com>", to: "", subject: "", date: "" },
    },
  ],
});
const threads = (n: number) => ({
  threads: Array.from({ length: n }, (_, i) => thread(`t${i}`)),
  labelsByAccount: {},
  nextPageToken: null,
  failedAccountIds: [],
});
const rulesOn = { toReply: true, awaitingReply: true };

function renderPage() {
  return render(
    <I18nProvider i18n={i18n}>
      <TodayPage />
    </I18nProvider>,
  );
}

beforeEach(() => {
  clearAnsweredThreads();
  i18n.loadAndActivate({ locale: "en", messages: {} });
  hooks.needs.mockReturnValue(ok(threads(2)));
  hooks.waiting.mockReturnValue(
    ok({ rows: [], failedAccountIds: [], moreAccountIds: [], rules: rulesOn }),
  );
  hooks.meetings.mockReturnValue(
    ok({
      events: [],
      hasCalendar: true,
      someUnreadable: false,
      failedCalendars: [],
    }),
  );
  hooks.fresh.mockReturnValue(ok(threads(0)));
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("Today page repairs", () => {
  it("does not say nobody is waited on when part of the list was not read, and offers the mail list, not Try again", () => {
    hooks.waiting.mockReturnValue(
      ok({
        rows: [],
        failedAccountIds: [],
        moreAccountIds: ["box-a"],
        rules: rulesOn,
      }),
    );
    renderPage();
    expect(screen.queryByText("You aren't waiting on anyone.")).toBeNull();
    expect(screen.getByText("Not every email was checked.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    const link = screen.getAllByRole("link", { name: "See all" })[0];
    expect(link.getAttribute("href")).toContain("/mail");
  });

  it("says so in one line also when rows are shown", () => {
    hooks.waiting.mockReturnValue(
      ok({
        rows: [
          {
            threadId: "w1",
            emailAccountId: "box-a",
            name: "Pat",
            subject: "Quote",
            snippet: "hello",
            date: new Date().toISOString(),
          },
        ],
        failedAccountIds: [],
        moreAccountIds: ["box-a"],
        rules: rulesOn,
      }),
    );
    renderPage();
    expect(screen.getByText("Quote — hello")).toBeTruthy();
    expect(screen.getAllByText("Not every email was checked.")).toHaveLength(1);
  });

  it("reads only the mailbox that failed and keeps the others", async () => {
    const mutate = vi.fn();
    hooks.waiting.mockReturnValue({
      ...ok({
        rows: [],
        failedAccountIds: ["box-b"],
        moreAccountIds: [],
        rules: rulesOn,
      }),
      mutate,
    });
    const fetched: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        fetched.push(url);
        return {
          ok: true,
          json: async () => ({
            rows: [],
            failedAccountIds: [],
            moreAccountIds: [],
            rules: rulesOn,
          }),
        };
      }),
    );
    renderPage();
    const button = screen.getAllByRole("button", { name: "Try again" })[0];
    await act(async () => {
      fireEvent.click(button);
      fireEvent.click(button);
    });
    // A second click while the read runs starts no second read.
    expect(fetched).toEqual([
      `/api/user/today/waiting?timeZone=${Intl.DateTimeFormat().resolvedOptions().timeZone}&emailAccountId=box-b`,
    ]);
    expect(mutate).toHaveBeenCalledTimes(1);
    vi.unstubAllGlobals();
  });

  it("names the mailbox that was too slow, with Try again", () => {
    hooks.waiting.mockReturnValue(
      ok({
        rows: [],
        failedAccountIds: ["box-b"],
        moreAccountIds: [],
        rules: rulesOn,
      }),
    );
    renderPage();
    expect(screen.getByText(/Couldn't read Home/)).toBeTruthy();
    expect(
      screen.getAllByRole("button", { name: "Try again" }),
    ).not.toHaveLength(0);
  });

  it("names the calendar that failed", () => {
    hooks.meetings.mockReturnValue(
      ok({
        events: [],
        hasCalendar: true,
        someUnreadable: true,
        failedCalendars: [{ emailAccountId: "box-b", provider: "microsoft" }],
      }),
    );
    renderPage();
    expect(screen.getByText(/calendar of Home/)).toBeTruthy();
  });

  it.each([
    "2026-12-25T12:00:00",
    "2026-12-28T12:00:00",
    "2026-12-31T12:00:00",
  ])("shows the date of a waiting row older than a day, on %s", (today) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(today));
    const sent = new Date(Date.now() - 3 * 86_400_000);
    hooks.waiting.mockReturnValue(
      ok({
        rows: [
          {
            threadId: "w1",
            emailAccountId: "box-a",
            name: "Pat",
            subject: "Quote",
            snippet: "hello",
            date: sent.toISOString(),
          },
        ],
        failedAccountIds: [],
        moreAccountIds: [],
        rules: rulesOn,
      }),
    );
    renderPage();
    const date = new Intl.DateTimeFormat("en", {
      day: "numeric",
      month: "short",
    }).format(sent);
    const waiting = screen.getByRole("region", { name: "Waiting on others" });
    expect(within(waiting).getByText(date)).toBeTruthy();
  });

  it("reads the line on top out when it is ready", () => {
    renderPage();
    const line = screen.getByText("Two things need you today.");
    expect(line.closest("[aria-live]")?.getAttribute("aria-live")).toBe(
      "polite",
    );
  });

  it("takes a mail answered here away at once", () => {
    renderPage();
    expect(screen.getByText("Two things need you today.")).toBeTruthy();
    act(() => markThreadAnswered("box-a", "t0"));
    expect(screen.getByText("One thing needs you today.")).toBeTruthy();
  });

  it("shows the thread again when the other person writes after the answer", () => {
    renderPage();
    act(() => markThreadAnswered("box-a", "t0"));
    expect(screen.getByText("One thing needs you today.")).toBeTruthy();
    const again = threads(2);
    again.threads[0].messages[0].internalDate = String(INCOMING + 60_000);
    hooks.needs.mockReturnValue(ok(again));
    cleanup();
    renderPage();
    expect(screen.getByText("Two things need you today.")).toBeTruthy();
  });

  it("does not count your own answer as a new message", () => {
    const mine = threads(2);
    mine.threads[0].messages.push({
      ...mine.threads[0].messages[0],
      id: "own",
      internalDate: String(INCOMING + 5000),
      labelIds: ["SENT"],
      headers: { from: "a@example.com", to: "", subject: "", date: "" },
    });
    hooks.needs.mockReturnValue(ok(mine));
    renderPage();
    act(() => markThreadAnswered("box-a", "t0"));
    expect(screen.getByText("One thing needs you today.")).toBeTruthy();
  });
});

describe("Today row", () => {
  it("keeps Join out of the row's own link, for pointer and keyboard", () => {
    render(
      <I18nProvider i18n={i18n}>
        <ul>
          <TodayRow
            external
            href="https://example.com/event"
            join="https://example.com/call"
            title="Planning"
          />
        </ul>
      </I18nProvider>,
    );
    const join = screen.getByRole("link", { name: "Join" });
    const own = screen.getByRole("link", { name: /Planning/ });
    expect(own.contains(join)).toBe(false);
    expect(join.className).not.toContain("absolute");
    expect(join.parentElement?.className).not.toContain("absolute");
  });
});

// SWR hands the focus event to the timer that existed when it loaded.
const realTimeout = setTimeout;
const settle = () => new Promise((resolve) => realTimeout(resolve, 20));

describe("Today data", () => {
  const fetcher = vi.fn(async () => ({}));
  // The default cache is the one that listens for the window coming back.
  const wrapper = ({ children }: { children: ReactNode }) => (
    <SWRConfig value={{ fetcher }}>{children}</SWRConfig>
  );

  it("coming back within 5 minutes asks for nothing; after 5 it does", async () => {
    vi.useFakeTimers();
    fetcher.mockClear();
    const { useWaiting } =
      await vi.importActual<typeof realData>("./use-today-data");
    renderHook(() => useWaiting(), { wrapper });
    await act(async () => {
      await settle();
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4 * 60_000);
      document.dispatchEvent(new Event("visibilitychange"));
      await settle();
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2 * 60_000);
      document.dispatchEvent(new Event("visibilitychange"));
      await settle();
    });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("the clock follows the time while the page stays open", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 26, 9, 0));
    const { useNowOnReturn } =
      await vi.importActual<typeof realData>("./use-today-data");
    const { result } = renderHook(() => useNowOnReturn());
    const first = result.current.getTime();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2 * 60_000);
    });
    expect(result.current.getTime() - first).toBeGreaterThanOrEqual(60_000);
    fireEvent.focus(window);
  });
});
