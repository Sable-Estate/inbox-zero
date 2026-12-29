// @vitest-environment jsdom

import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ThreadReader } from "@/app/(app)/[emailAccountId]/mail/ThreadReader";
import type { ThreadMessage } from "@/components/email-list/types";
import { hideSendingDraftMessages } from "@/hooks/useHiddenDraftMessageIds";

vi.mock("@/env", () => ({
  env: { NEXT_PUBLIC_SUPPORT_EMAIL: "support@example.com" },
}));
vi.mock("@/providers/EmailAccountProvider", () => ({
  useAccount: () => ({
    emailAccountId: "account-1",
    userEmail: "owner@example.com",
  }),
}));
vi.mock("@/app/(app)/[emailAccountId]/mail/ReaderToolbar", () => ({
  ReaderToolbar: ({
    subject,
    participantsPanel,
  }: {
    subject: string;
    participantsPanel?: { onToggle: () => void };
  }) => (
    <>
      <h1>{subject}</h1>
      <button onClick={participantsPanel?.onToggle} type="button">
        people
      </button>
    </>
  ),
}));
vi.mock("@/components/email-list/EmailThread", () => ({
  EmailThread: ({
    renderToolbar,
    onOpenSenderContext,
    messages,
  }: {
    renderToolbar: () => ReactNode;
    onOpenSenderContext: (message: ThreadMessage) => void;
    messages: ThreadMessage[];
  }) => (
    <>
      {renderToolbar()}
      <button onClick={() => onOpenSenderContext(messages[0])} type="button">
        sender
      </button>
    </>
  ),
}));
vi.mock("@/app/(app)/[emailAccountId]/mail/SenderContextPanel", () => ({
  SenderContextPanel: () => <div data-testid="sender-context-panel" />,
}));
vi.mock("@/components/team-comments/PublisherDiscussion", () => ({
  PublisherDiscussion: () => null,
}));

let readerWidth = 1200;

class MockResizeObserver {
  readonly callback: (entries: unknown[]) => void;
  constructor(callback: (entries: unknown[]) => void) {
    this.callback = callback;
  }
  observe() {
    this.callback([{ contentRect: { width: readerWidth } }]);
  }
  unobserve() {}
  disconnect() {}
}

(globalThis as { ResizeObserver?: typeof MockResizeObserver }).ResizeObserver =
  MockResizeObserver;

describe("ThreadReader", () => {
  beforeEach(() => {
    readerWidth = 1200;
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("engine off")));
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("explains a thread that failed to load and offers a retry", () => {
    const refetch = vi.fn();

    renderReader({
      error: {
        info: { error: "This conversation isn't available yet." },
        status: 404,
      },
      refetch,
    });

    expect(
      screen.getByText("This conversation isn't available yet."),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(refetch).toHaveBeenCalledTimes(1);
  });

  it("keeps the conversation mounted when a background refresh fails", () => {
    renderReader({
      messages: [createMessage("message-1", "Reply in progress", ["INBOX"])],
      error: { info: { error: "Temporary refresh failure" }, status: 503 },
      refetch: vi.fn(),
    });
    expect(
      screen.getByRole("heading", { name: "Reply in progress" }),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("titles the thread from its shown messages, not a draft hidden for a pending send", () => {
    const showDraftAgain = hideSendingDraftMessages("account-1", ["draft-1"]);
    try {
      renderReader({
        refetch: vi.fn(),
        messages: [
          createMessage("message-1", "Quarterly plan", ["INBOX"]),
          createMessage("draft-1", "Re: Quarterly plan", ["DRAFT"]),
        ],
      });

      expect(
        screen.getByRole("heading", { name: "Quarterly plan" }),
      ).toBeTruthy();
    } finally {
      showDraftAgain();
    }
  });
});

describe("ThreadReader people panel", () => {
  const people = [createMessage("m1", "Plan", ["INBOX"])];
  const panel = () => screen.queryByTestId("thread-participants-panel");

  beforeEach(() => {
    readerWidth = 1200;
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("engine off")));
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("opens and closes with the toolbar button", async () => {
    renderReader({ refetch: vi.fn(), messages: people });
    expect(panel()).toBeNull();
    fireEvent.click(screen.getByText("people"));
    expect(await screen.findByTestId("thread-participants-panel")).toBeTruthy();
    fireEvent.click(screen.getByText("people"));
    await waitFor(() => expect(panel()).toBeNull());
  });

  it("opening either panel closes the other", async () => {
    renderReader({ refetch: vi.fn(), messages: people });
    fireEvent.click(screen.getByText("people"));
    await screen.findByTestId("thread-participants-panel");
    fireEvent.click(screen.getByText("sender"));
    await screen.findByTestId("sender-context-panel");
    expect(panel()).toBeNull();
    fireEvent.click(screen.getByText("people"));
    await screen.findByTestId("thread-participants-panel");
    expect(screen.queryByTestId("sender-context-panel")).toBeNull();
  });

  it("closes on another thread and reopens without the earlier selection", async () => {
    const view = renderReader({ refetch: vi.fn(), messages: people });
    fireEvent.click(screen.getByText("people"));
    fireEvent.click(await screen.findByRole("checkbox", { name: /sender/ }));
    expect(
      screen
        .getByRole("checkbox", { name: /sender/ })
        .getAttribute("data-state"),
    ).toBe("checked");

    view.rerender(readerElement({ messages: people, threadId: "thread-2" }));
    expect(panel()).toBeNull();
    fireEvent.click(screen.getByText("people"));
    const box = await screen.findByRole("checkbox", { name: /sender/ });
    expect(box.getAttribute("data-state")).toBe("unchecked");
  });

  it("closes when one of its links is clicked", async () => {
    renderReader({ refetch: vi.fn(), messages: people });
    fireEvent.click(screen.getByText("people"));
    fireEvent.click(
      (await screen.findAllByRole("link", { name: "Other threads" }))[0],
    );
    await waitFor(() => expect(panel()).toBeNull());
  });

  it("closes on Escape without closing the reader", async () => {
    const onBackToInbox = vi.fn();
    const onDocumentKey = vi.fn();
    document.addEventListener("keydown", onDocumentKey);
    renderReader({ refetch: vi.fn(), messages: people, onBackToInbox });
    fireEvent.click(screen.getByText("people"));
    const aside = await screen.findByTestId("thread-participants-panel");
    fireEvent.keyDown(aside, { key: "Escape" });
    document.removeEventListener("keydown", onDocumentKey);
    await waitFor(() => expect(panel()).toBeNull());
    expect(onDocumentKey).not.toHaveBeenCalled();
    expect(onBackToInbox).not.toHaveBeenCalled();
    expect(screen.getByRole("heading", { name: "Plan" })).toBeTruthy();
  });

  it("is a sheet below the inline width and a pane from it", async () => {
    readerWidth = 879;
    const narrow = renderReader({ refetch: vi.fn(), messages: people });
    fireEvent.click(screen.getByText("people"));
    await screen.findByRole("dialog");
    expect(panel()).toBeNull();
    narrow.unmount();

    readerWidth = 880;
    renderReader({ refetch: vi.fn(), messages: people });
    fireEvent.click(screen.getByText("people"));
    await screen.findByTestId("thread-participants-panel");
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});

function renderReader(props: Parameters<typeof readerElement>[0]) {
  return render(readerElement(props));
}

function readerElement({
  error,
  refetch = vi.fn(),
  messages = [],
  threadId = "thread-1",
  onBackToInbox = vi.fn(),
}: {
  error?: Parameters<typeof ThreadReader>[0]["error"];
  refetch?: () => void;
  messages?: ThreadMessage[];
  threadId?: string;
  onBackToInbox?: () => void;
}) {
  return (
    <ThreadReader
      detailSelectionSettled
      enableMessageNavigation={false}
      error={error}
      labelHref={() => "/labels"}
      layout="split"
      loading={false}
      messages={messages}
      onSnooze={vi.fn()}
      onArchive={vi.fn()}
      isUnread={false}
      onMarkRead={vi.fn()}
      onMarkUnread={vi.fn()}
      onBackToInbox={onBackToInbox}
      refetch={refetch}
      thread={null}
      threadId={threadId}
      userLabels={{}}
    />
  );
}

function createMessage(id: string, subject: string, labelIds: string[]) {
  return {
    id,
    threadId: "thread-1",
    labelIds,
    headers: {
      subject,
      from: "sender@example.com",
      to: "owner@example.com",
      date: "",
    },
  } as unknown as ThreadMessage;
}
