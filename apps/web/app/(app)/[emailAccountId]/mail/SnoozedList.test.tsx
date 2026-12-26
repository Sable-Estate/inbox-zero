/** @vitest-environment jsdom */

import React from "react";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ThreadList } from "./ThreadList";
import { SnoozedListNote } from "./SnoozedListNote";
import { MailboxDisplayProvider } from "./MailboxDisplayContext";
import { useEndSnooze } from "./use-end-snooze";
import { loadSnoozedUntil } from "./snoozed-until";
import { MAILBOX_COLORS } from "@/utils/mailbox/mailbox-display";
import type { ListThread } from "./types";

(globalThis as { React?: typeof React }).React = React;

const toasts = vi.hoisted(() => ({
  actions: [] as Array<{ label: string; onClick: () => void }>,
}));

vi.mock("@/components/tags/tag-actions", () => ({
  acceptOrRefuse: vi.fn(),
}));
vi.mock("@/components/tags/use-tags", () => ({
  TAGS_CHANGED_EVENT: "raven:tags-changed",
  withNames: (tags: unknown[]) => tags,
  useTagMenu: () => ({
    loaded: true,
    enabled: false,
    tags: [],
    mailAfter: {},
  }),
  usePlaceTags: () => undefined,
}));
vi.mock("@/providers/EmailAccountProvider", () => ({
  useAccount: () => ({ emailAccountId: "a", provider: "google" }),
}));
vi.mock("@/hooks/useSentMessageOpens", () => ({
  useSentMessageOpensForThreads: () => ({ data: undefined }),
}));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
vi.mock("@/components/Toast", () => ({
  toastSuccess: (o: { action?: { label: string; onClick: () => void } }) => {
    if (o.action) toasts.actions.push(o.action);
  },
  toastError: vi.fn(),
}));
vi.mock("@inboxzero/mail-ui/MailboxSurface", () => ({
  MailboxThreadList: (props: {
    items: ListThread[];
    getKey: (t: ListThread) => string;
    renderItem: (input: unknown) => React.ReactNode;
  }) => (
    <div>
      {props.items.map((item, index) => (
        <div key={props.getKey(item)}>
          {props.renderItem({
            item,
            index,
            rowKey: props.getKey(item),
            isFocused: false,
            isSelected: false,
            hasAnySelection: false,
            selectionEnabled: false,
            onOpen: () => {},
            onToggleSelect: () => {},
            onSelectRangeTo: () => {},
          })}
        </div>
      ))}
    </div>
  ),
}));

const displays = {
  a: { id: "a", name: "Home", color: MAILBOX_COLORS[0] },
  b: { id: "b", name: "Work", color: MAILBOX_COLORS[1] },
  c: { id: "c", name: "Club", color: MAILBOX_COLORS[2] },
};

const until = new Date(Date.now() + 24 * 3600 * 1000);
let calls: Array<{ url: string; init?: RequestInit }>;

beforeEach(() => {
  calls = [];
  toasts.actions.length = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      return { ok: true, status: 200, json: async () => ({}) } as Response;
    }),
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Snoozed list in the mail screen", () => {
  it("shows rows with their until text, names the mailbox that failed, ends a snooze in the row's own mailbox and undoes it with the same time", async () => {
    const snoozed = await loadSnoozedUntil({
      accountIds: ["a", "b", "c"],
      joined: true,
      fetchImpl: (async (_u: string, init?: RequestInit) => {
        const id = (init?.headers as Record<string, string>)[
          "X-Email-Account-ID"
        ];
        if (id === "c") return { ok: false, status: 500 } as Response;
        return {
          ok: true,
          json: async () => ({
            threads: [
              {
                threadId: id === "a" ? "t1" : "t2",
                scheduledFor: until.toISOString(),
              },
            ],
          }),
        } as Response;
      }) as unknown as typeof fetch,
    });
    const refresh = vi.fn(async () => {});
    render(
      <MailboxDisplayProvider value={displays}>
        <Screen
          failedAccountIds={snoozed.failedAccountIds}
          refresh={refresh}
          until={snoozed.until}
        />
      </MailboxDisplayProvider>,
    );

    expect(
      screen.getByText(/Couldn't read the snooze times of: Club/),
    ).toBeTruthy();
    expect(screen.getAllByText(/^Until /)).toHaveLength(2);
    expect(screen.queryByRole("button", { name: "Snooze" })).toBeNull();

    const buttons = screen.getAllByRole("button", {
      name: "Back to inbox now",
    });
    expect(buttons).toHaveLength(2);
    fireEvent.click(buttons[1]);
    await waitFor(() => expect(toasts.actions).toHaveLength(1));
    expect(calls[0].init?.method).toBe("DELETE");
    expect(
      (calls[0].init?.headers as Record<string, string>)["X-Email-Account-ID"],
    ).toBe("b");
    expect(calls[0].init?.body).toBe(JSON.stringify({ threadIds: ["t2"] }));

    toasts.actions[0].onClick();
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[1].init?.method).toBe("POST");
    expect(
      (calls[1].init?.headers as Record<string, string>)["X-Email-Account-ID"],
    ).toBe("b");
    expect(calls[1].init?.body).toBe(
      JSON.stringify({ threadIds: ["t2"], snoozedUntil: until.toISOString() }),
    );
  });
});

function Screen({
  failedAccountIds,
  refresh,
  until,
}: {
  failedAccountIds: string[];
  refresh: () => Promise<unknown>;
  until: Map<string, Date>;
}) {
  const endSnooze = useEndSnooze({ untilByKey: until, refresh });
  const threads = [thread("a", "t1"), thread("b", "t2")];
  return (
    <>
      <SnoozedListNote failedAccountIds={failedAccountIds} />
      <ThreadList
        focusedIndex={0}
        isSelected={() => false}
        layout="list"
        listKey="snoozed"
        isLoadingMore={false}
        onLoadMore={() => {}}
        onOpenThread={() => {}}
        onRowAction={(action, t) => {
          if (action === "unsnooze")
            endSnooze(
              "account" in t ? t.account.id : "a",
              t.id,
              `${"account" in t ? t.account.id : "a"}:${t.id}`,
            );
        }}
        onSelectRangeTo={() => {}}
        onToggleSelect={() => {}}
        selectedCount={0}
        showLoadMore={false}
        snoozedUntilByKey={until}
        threads={threads}
        userEmail="me@example.com"
        userLabels={{}}
      />
    </>
  );
}

function thread(accountId: string, id: string): ListThread {
  const date = "2026-12-24T10:00:00.000Z";
  return {
    id,
    messageIds: [`m-${id}`],
    snippet: "Snippet",
    plan: undefined,
    plans: [],
    participantMessages: undefined,
    account: { id: accountId, email: `${accountId}@example.com` },
    messages: [
      {
        id: `m-${id}`,
        threadId: id,
        snippet: "Snippet",
        subject: `Subject ${id}`,
        date,
        internalDate: String(Date.parse(date)),
        labelIds: ["INBOX"],
        parentFolderId: undefined,
        headers: {
          from: "Ada <ada@example.com>",
          to: "me@example.com",
          date,
          subject: `Subject ${id}`,
        },
      },
    ],
  } as unknown as ListThread;
}
