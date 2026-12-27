/** @vitest-environment jsdom */

import React from "react";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ThreadList } from "./ThreadList";

(globalThis as { React?: typeof React }).React = React;

vi.mock("@/providers/EmailAccountProvider", () => ({
  useAccount: () => ({ emailAccountId: "acc" }),
}));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => true }));
vi.mock("@/hooks/useSentMessageOpens", () => ({
  useSentMessageOpensForThreads: () => ({ opens: {} }),
}));
vi.mock("./ThreadRow", () => ({
  ThreadRow: () => <div>row</div>,
}));

afterEach(cleanup);

describe("ThreadList on a phone", () => {
  it("keeps room under the last row for the compose button", () => {
    render(
      <ThreadList
        expandedPreview={false}
        focusedIndex={-1}
        isLoadingMore={false}
        isSelected={() => false}
        layout="list"
        listKey="inbox"
        onLoadMore={() => {}}
        onOpenThread={() => {}}
        onSelectRangeTo={() => {}}
        onToggleSelect={() => {}}
        selectedCount={0}
        showLoadMore={false}
        threads={[
          {
            id: "t1",
            messageIds: ["m1"],
            snippet: "",
            plans: [],
            messages: [
              {
                id: "m1",
                threadId: "t1",
                snippet: "",
                subject: "Subject",
                date: "2026-01-01T00:00:00.000Z",
                internalDate: "1767225600000",
                labelIds: ["INBOX"],
                headers: { from: "a@example.test", to: "b@example.test" },
              },
            ],
          } as never,
        ]}
        userEmail="b@example.test"
        userLabels={{}}
      />,
    );
    expect(screen.getByRole("listbox").className).toContain(
      "max-[820px]:pb-20",
    );
  });
});
