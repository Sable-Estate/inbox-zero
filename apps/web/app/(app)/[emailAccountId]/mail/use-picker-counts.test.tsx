/** @vitest-environment jsdom */

import React from "react";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { usePickerCounts } from "./use-picker-counts";

(globalThis as { React?: typeof React }).React = React;

const client = vi.hoisted(() => ({
  observeMailboxCounts: vi.fn(),
}));
vi.mock("@inboxzero/mail-react/MailEngineProvider", () => ({
  useOptionalMailClient: () => client,
}));

afterEach(() => {
  cleanup();
  client.observeMailboxCounts.mockReset();
});

const predicate = { kind: "role", role: "inbox" } as const;

function Probe({ enabled }: { enabled: boolean }) {
  const counts = usePickerCounts({
    enabled,
    requests: [
      { id: "a", accountIds: ["a"], predicate },
      { id: "all", accountIds: ["a", "b"], predicate },
    ],
  });
  return (
    <ul>
      {["a", "all"].map((id) => (
        <li key={id}>
          {id}: {counts.has(id) ? counts.get(id)?.unread : "unknown"}
        </li>
      ))}
    </ul>
  );
}

function handle(data: unknown) {
  return {
    getSnapshot: () => ({ data }),
    subscribe: () => () => {},
    close: vi.fn(),
  };
}

describe("usePickerCounts", () => {
  it("asks the mail client once per set of mailboxes, only while enabled", () => {
    client.observeMailboxCounts.mockReturnValue(handle(undefined));
    const { rerender } = render(<Probe enabled={false} />);
    expect(client.observeMailboxCounts).not.toHaveBeenCalled();
    rerender(<Probe enabled />);
    expect(
      client.observeMailboxCounts.mock.calls.map(([q]) => q.accountIds),
    ).toEqual([["a"], ["a", "b"]]);
  });

  it("shows nothing for a number that isn't known, and the number once it is", () => {
    client.observeMailboxCounts.mockImplementation(({ accountIds }) =>
      accountIds.length === 1
        ? handle({
            counts: [
              { id: "a", unreadConversations: 3, matchingConversations: 9 },
            ],
          })
        : handle(undefined),
    );
    render(<Probe enabled />);
    expect(screen.getByText("a: 3")).toBeTruthy();
    expect(screen.getByText("all: unknown")).toBeTruthy();
  });
});
