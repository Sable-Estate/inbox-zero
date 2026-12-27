// @vitest-environment jsdom

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ThreadMessage } from "@/components/email-list/types";
import { EmailMessage } from "@/components/email-list/EmailMessage";
import { useMessageHeaderActions } from "@/components/email-list/message-header-actions";
import {
  expectPhoneReadyButtons,
  isShownAtWidth,
} from "@/components/email-list/touch-target.test-utils";
import type { AssistantDraftStatus } from "@/hooks/useAssistantDraftStatus";
import { rememberReplacedDraftMessage } from "@/utils/mail-engine/reply-drafts";

const mocks = vi.hoisted(() => ({
  discardMailboxDraft: vi.fn(),
  toastError: vi.fn(),
  popOutReply: vi.fn(),
  poppedOutDraftSessionId: undefined as string | undefined,
}));

vi.mock("@/utils/mail-engine/discard-mailbox-draft", () => ({
  discardMailboxDraft: mocks.discardMailboxDraft,
}));
vi.mock("swr", () => ({
  default: () => ({ data: undefined }),
}));
vi.mock("@/providers/EmailAccountProvider", () => ({
  useAccount: () => ({
    emailAccount: undefined,
    emailAccountId: "account-1",
    userEmail: "user@example.com",
  }),
}));
vi.mock("@/providers/ComposeModalProvider", () => ({
  useComposeModal: () => ({
    popOutReply: mocks.popOutReply,
    poppedOutDraftSessionId: mocks.poppedOutDraftSessionId,
  }),
}));
vi.mock("@/env", () => ({
  env: { NEXT_PUBLIC_CONTACTS_ENABLED: false },
}));
vi.mock("@/components/Tooltip", () => ({
  Tooltip: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock("@/components/email-list/EmailContents", () => ({
  HtmlEmail: () => null,
  PlainEmail: ({ text }: { text: string }) => <p>{text}</p>,
}));
vi.mock("@/components/email-list/EmailAttachments", () => ({
  EmailAttachments: () => null,
}));
vi.mock("@/components/email-list/EmailDetails", () => ({
  EmailDetails: () => null,
}));
vi.mock("@/components/Toast", () => ({ toastError: mocks.toastError }));
vi.mock("@/app/(app)/[emailAccountId]/compose/ComposeEmailFormLazy", () => ({
  ComposeEmailFormLazy: ({
    onDiscard,
    onPopOut,
    onSuccess,
    replyingToEmail,
    quote,
  }: {
    onDiscard: () => void;
    onPopOut?: () => void;
    onSuccess?: (messageId: string, threadId: string) => void;
    quote?: string;
    replyingToEmail?: {
      to?: string;
      cc?: string;
      threadId?: string;
      forwardedMessageId?: string;
      forwardedAttachments?: Array<{ filename: string }>;
    };
  }) => (
    <div
      data-testid="composer"
      data-inline-reply="true"
      data-quote={quote}
      data-thread-id={replyingToEmail?.threadId}
      data-to={replyingToEmail?.to}
      data-cc={replyingToEmail?.cc}
      data-forwarded-message-id={replyingToEmail?.forwardedMessageId}
      data-forwarded-attachments={replyingToEmail?.forwardedAttachments
        ?.map((attachment) => attachment.filename)
        .join(",")}
    >
      <span>{replyingToEmail?.to ? "reply" : "forward"}</span>
      <textarea aria-label="Email message" />
      <button onClick={onDiscard} type="button">
        Discard draft
      </button>
      <button aria-label="Pop out draft" onClick={onPopOut} type="button" />
      <button
        onClick={() => onSuccess?.("sent-1", replyingToEmail?.threadId ?? "")}
        type="button"
      >
        Send
      </button>
    </div>
  ),
}));

describe("EmailMessage draft recovery", () => {
  afterEach(cleanup);

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns focus to the message when Escape is pressed in a provider draft", () => {
    render(
      <EmailMessage
        draftMessages={[createMessage("draft-1")]}
        expanded
        message={createMessage("message-1")}
        onSendSuccess={vi.fn()}
        refetch={vi.fn()}
        showReplyButton
      />,
    );

    const editor = screen.getByRole("textbox", { name: "Email message" });
    editor.focus();
    expect(document.activeElement).toBe(editor);

    fireEvent.keyDown(editor, { key: "Escape" });

    expect(document.activeElement).toBe(screen.getByRole("listitem"));
    expect(screen.getByTestId("composer")).toBeTruthy();
  });

  it("restores a provider draft when the mail engine refuses the discard", async () => {
    let refuseDiscard: (error: Error) => void = () => {};
    mocks.discardMailboxDraft.mockReturnValue(
      new Promise((_, reject) => {
        refuseDiscard = reject;
      }),
    );
    const refetch = vi.fn();

    render(
      <EmailMessage
        draftMessages={[createMessage("draft-1")]}
        expanded
        message={createMessage("message-1")}
        onSendSuccess={vi.fn()}
        refetch={refetch}
        showReplyButton
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Discard draft" }));
    expect(screen.queryByTestId("composer")).toBeNull();

    await act(async () => {
      refuseDiscard(new Error("Mail is full of pending actions."));
    });

    expect(screen.getByTestId("composer")).toBeTruthy();
    expect(mocks.toastError).toHaveBeenCalledWith({
      description: "Mail is full of pending actions.",
    });
  });

  it("keeps a newer compose mode open when an earlier discard fails", async () => {
    let rejectDiscard: (error: Error) => void = () => {};
    mocks.discardMailboxDraft.mockReturnValue(
      new Promise((_, reject) => {
        rejectDiscard = reject;
      }),
    );
    const refetch = vi.fn();

    render(
      <EmailMessage
        draftMessages={[createMessage("draft-1")]}
        expanded
        message={createMessage("message-1")}
        onSendSuccess={vi.fn()}
        refetch={refetch}
        showReplyButton
      />,
    );

    expect(screen.getByTestId("composer").textContent).toContain("reply");
    fireEvent.click(screen.getByRole("button", { name: "Discard draft" }));
    expect(screen.queryByTestId("composer")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Forward" }));
    expect(screen.getByTestId("composer").textContent).toContain("forward");

    await act(async () => {
      rejectDiscard(new Error("Request failed"));
    });

    expect(
      screen.getAllByTestId("composer").map((composer) => composer.textContent),
    ).toEqual(["replyDiscard draftSend", "forwardDiscard draftSend"]);
    fireEvent.click(screen.getByRole("button", { name: "Reply" }));
    expect(
      screen.getAllByTestId("composer").map((composer) => composer.textContent),
    ).toEqual(["replyDiscard draftSend"]);
    expect(mocks.toastError).toHaveBeenCalledWith({
      description: "Request failed",
    });
  });
});

describe("EmailMessage reply", () => {
  afterEach(cleanup);

  it("expands a collapsed message so the reply composer can mount", () => {
    const onExpand = vi.fn();
    const view = render(
      <EmailMessage
        expanded={false}
        message={createMessage("message-1")}
        onSendSuccess={vi.fn()}
        onExpand={onExpand}
        onToggle={vi.fn()}
        refetch={vi.fn()}
        showReplyButton
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Reply" }));
    expect(onExpand).toHaveBeenCalledOnce();
    expect(screen.queryByRole("textbox", { name: "Email message" })).toBeNull();

    view.rerender(
      <EmailMessage
        expanded
        message={createMessage("message-1")}
        onSendSuccess={vi.fn()}
        onExpand={onExpand}
        onToggle={vi.fn()}
        refetch={vi.fn()}
        showReplyButton
      />,
    );
    expect(screen.getByRole("textbox", { name: "Email message" })).toBeTruthy();
  });

  it("quotes the selected text when Enter opens the reply", () => {
    render(
      <EmailMessage
        expanded
        message={createMessage("message-1")}
        onSendSuccess={vi.fn()}
        refetch={vi.fn()}
        selected
        showReplyButton
      />,
    );
    const body = screen.getByText("Message body");
    const range = document.createRange();
    range.selectNodeContents(body);
    window.getSelection()?.removeAllRanges();
    window.getSelection()?.addRange(range);

    fireEvent.keyDown(screen.getByRole("listitem"), { key: "Enter" });

    expect(screen.getByTestId("composer").dataset.quote).toBe("Message body");
  });

  // Autosave puts the reply in the mailbox, and sync can bring that copy back
  // before the thread learns it belongs to the open composer.
  it("keeps typing in a new reply when a mailbox draft for it syncs in", () => {
    const props = {
      expanded: true,
      message: createMessage("message-1"),
      onSendSuccess: vi.fn(),
      refetch: vi.fn(),
      showReplyButton: true,
    };
    const view = render(<EmailMessage {...props} />);
    fireEvent.click(screen.getByRole("button", { name: "Reply" }));
    const editor = screen.getByRole("textbox", { name: "Email message" });
    editor.focus();

    view.rerender(
      <EmailMessage {...props} draftMessages={[createMessage("draft-1")]} />,
    );

    expect(screen.getAllByTestId("composer")).toHaveLength(1);
    expect(screen.getByRole("textbox", { name: "Email message" })).toBe(editor);
    expect(document.activeElement).toBe(editor);
  });

  it("addresses the reply to the sender's Reply-To address", () => {
    const message = createMessage("message-1");
    render(
      <EmailMessage
        expanded
        message={{
          ...message,
          headers: {
            ...message.headers,
            from: "Support <messages@helpdesk.example>",
            "reply-to": "Support <session-123@helpdesk.example>",
          },
        }}
        onSendSuccess={vi.fn()}
        refetch={vi.fn()}
        showReplyButton
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Reply" }));

    expect(screen.getByTestId("composer").dataset.to).toBe(
      "Support <session-123@helpdesk.example>",
    );
  });

  it("names To and Cc recipients in the recipient summary", () => {
    const message = createMessage("message-1");
    render(
      <EmailMessage
        expanded
        message={{
          ...message,
          headers: {
            ...message.headers,
            to: "Alex Kim <alex@example.com>, user@example.com",
            cc: '"Doe, Jane" <jane@example.com>, Sam Lee <sam@example.com>, user@example.com',
          },
        }}
        onSendSuccess={vi.fn()}
        onToggle={vi.fn()}
        refetch={vi.fn()}
        showReplyButton
      />,
    );

    expect(screen.getByText("me, Alex, Jane, Sam")).toBeTruthy();
  });
});

describe("EmailMessage pop out", () => {
  afterEach(() => {
    cleanup();
    mocks.poppedOutDraftSessionId = undefined;
  });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("moves a reply into its own window and back when it is dismissed", () => {
    render(
      <EmailMessage
        defaultComposeMode="reply"
        expanded
        message={createMessage("message-1")}
        onSendSuccess={vi.fn()}
        refetch={vi.fn()}
        showReplyButton
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Pop out draft" }));

    expect(mocks.popOutReply).toHaveBeenCalledWith(
      expect.objectContaining({
        emailAccountId: "account-1",
        draftSessionId: "message-1:reply",
        draftKeyMessageId: "message-1",
        draftMode: "reply",
        replyingToEmail: expect.objectContaining({ threadId: "thread-1" }),
      }),
    );
    expect(screen.queryByTestId("composer")).toBeNull();

    act(() => {
      mocks.popOutReply.mock.calls[0][0].onReturn();
    });
    expect(screen.getByTestId("composer")).toBeTruthy();
  });

  it("keeps a popped-out draft out of the thread when it remounts", () => {
    mocks.poppedOutDraftSessionId = "draft-1:reply";
    render(
      <EmailMessage
        draftMessages={[createMessage("draft-1")]}
        expanded
        message={createMessage("message-1")}
        onSendSuccess={vi.fn()}
        refetch={vi.fn()}
        showReplyButton
      />,
    );

    expect(screen.queryByTestId("composer")).toBeNull();
  });

  it("the person popped the draft out before the answer", () => {
    const props = {
      assistantDraftStatus: { resolved: false } as AssistantDraftStatus,
      draftMessages: [createMessage("draft-1")],
      expanded: true,
      message: createMessage("message-1"),
      onSendSuccess: vi.fn(),
      refetch: vi.fn(),
      showReplyButton: true,
    };
    const view = render(<EmailMessage {...props} />);
    // Unknown yet, so the draft must be opened first before it can be
    // popped out at all.
    fireEvent.click(screen.getByRole("button", { name: "Reply" }));
    fireEvent.click(screen.getByRole("button", { name: "Pop out draft" }));
    expect(mocks.popOutReply).toHaveBeenCalledOnce();
    expect(screen.queryByTestId("composer")).toBeNull();

    mocks.poppedOutDraftSessionId = "draft-1:reply";
    view.rerender(
      <EmailMessage
        {...props}
        assistantDraftStatus={{ resolved: true, draftMessageId: "draft-1" }}
      />,
    );

    // The late answer resolving to the assistant's draft must not reopen it
    // inline, nor hide it behind a review button: it is already out, in its
    // own window.
    expect(screen.queryByTestId("composer")).toBeNull();
  });

  // Round 4: a later, different answer for the same thread must be followed
  // (the hook no longer locks in its first answer for good), but never for
  // a draft the person has already acted on.
  it("follows a later, different answer when the draft is untouched", () => {
    const props = {
      assistantDraftStatus: {
        resolved: true,
        draftMessageId: null,
      } as AssistantDraftStatus,
      draftMessages: [createMessage("draft-1")],
      expanded: true,
      message: createMessage("message-1"),
      onSendSuccess: vi.fn(),
      refetch: vi.fn(),
      showReplyButton: true,
    };
    const view = render(<EmailMessage {...props} />);
    // Not the assistant's: opens by itself, same as today.
    expect(screen.getByTestId("composer")).toBeTruthy();

    // A later answer for the same thread now names this very draft as the
    // assistant's.
    view.rerender(
      <EmailMessage
        {...props}
        assistantDraftStatus={{ resolved: true, draftMessageId: "draft-1" }}
      />,
    );

    expect(screen.queryByTestId("composer")).toBeNull();
  });

  it("never closes a draft the person already opened, even once a second, later answer names it as the assistant's", () => {
    const props = {
      assistantDraftStatus: { resolved: false } as AssistantDraftStatus,
      draftMessages: [createMessage("draft-1")],
      expanded: true,
      message: createMessage("message-1"),
      onSendSuccess: vi.fn(),
      refetch: vi.fn(),
      showReplyButton: true,
    };
    const view = render(<EmailMessage {...props} />);
    fireEvent.click(screen.getByRole("button", { name: "Reply" }));
    expect(screen.getByTestId("composer")).toBeTruthy();

    // First answer: not the assistant's. Must stay open (already true from
    // round 3).
    view.rerender(
      <EmailMessage
        {...props}
        assistantDraftStatus={{ resolved: true, draftMessageId: null }}
      />,
    );
    expect(screen.getByTestId("composer")).toBeTruthy();

    // Second, later answer: now claims this draft is the assistant's. Still
    // must not close it -- the person already opened it.
    view.rerender(
      <EmailMessage
        {...props}
        assistantDraftStatus={{ resolved: true, draftMessageId: "draft-1" }}
      />,
    );
    expect(screen.getByTestId("composer")).toBeTruthy();
  });

  // Closing the typing gap: a draft that opened by itself (nothing decided
  // yet) is still the person's draft the moment they do anything real in
  // it, even with no button ever clicked.
  it("keeps typing in a draft that opened by itself, even once a later answer names it as the assistant's", () => {
    const props = {
      assistantDraftStatus: {
        resolved: true,
        draftMessageId: null,
      } as AssistantDraftStatus,
      draftMessages: [createMessage("draft-1")],
      expanded: true,
      message: createMessage("message-1"),
      onSendSuccess: vi.fn(),
      refetch: vi.fn(),
      showReplyButton: true,
    };
    const view = render(<EmailMessage {...props} />);
    const editor = screen.getByRole("textbox", { name: "Email message" });
    fireEvent.input(editor, { target: { value: "Thanks, got it" } });

    view.rerender(
      <EmailMessage
        {...props}
        assistantDraftStatus={{ resolved: true, draftMessageId: "draft-1" }}
      />,
    );

    expect(screen.getByRole("textbox", { name: "Email message" })).toBe(editor);
    expect((editor as HTMLTextAreaElement).value).toBe("Thanks, got it");
  });

  it("closes a draft that opened by itself if it was only focused, with no typing, paste, pointer or key interaction", () => {
    const props = {
      assistantDraftStatus: {
        resolved: true,
        draftMessageId: null,
      } as AssistantDraftStatus,
      draftMessages: [createMessage("draft-1")],
      expanded: true,
      message: createMessage("message-1"),
      onSendSuccess: vi.fn(),
      refetch: vi.fn(),
      showReplyButton: true,
    };
    const view = render(<EmailMessage {...props} />);
    const editor = screen.getByRole("textbox", { name: "Email message" });
    act(() => {
      editor.focus();
    });
    expect(document.activeElement).toBe(editor);

    view.rerender(
      <EmailMessage
        {...props}
        assistantDraftStatus={{ resolved: true, draftMessageId: "draft-1" }}
      />,
    );

    expect(screen.queryByTestId("composer")).toBeNull();
  });

  // The coordinator's order-fault fixes: a draft's open/closed state is now
  // worked out fresh on every render from the current answer and the
  // person's own decisions, so it can't matter which of the answer and the
  // draft itself showed up first.
  it("stays behind Review draft reply when the assistant's draft only arrives on a later refetch, after the answer already named it", () => {
    const props = {
      assistantDraftStatus: {
        resolved: true,
        draftMessageId: "draft-1",
      } as AssistantDraftStatus,
      draftMessages: [] as ThreadMessage[],
      expanded: true,
      message: createMessage("message-1"),
      onSendSuccess: vi.fn(),
      refetch: vi.fn(),
      showReplyButton: true,
    };
    const view = render(<EmailMessage {...props} />);
    expect(screen.queryByTestId("composer")).toBeNull();

    // The draft itself only shows up now, on a later refetch.
    view.rerender(
      <EmailMessage {...props} draftMessages={[createMessage("draft-1")]} />,
    );

    expect(screen.queryByTestId("composer")).toBeNull();
  });

  it("closes a draft that arrives while the answer is still pending, then opens it once the answer says it is not the assistant's", () => {
    const props = {
      assistantDraftStatus: { resolved: false } as AssistantDraftStatus,
      draftMessages: [] as ThreadMessage[],
      expanded: true,
      message: createMessage("message-1"),
      onSendSuccess: vi.fn(),
      refetch: vi.fn(),
      showReplyButton: true,
    };
    const view = render(<EmailMessage {...props} />);
    expect(screen.queryByTestId("composer")).toBeNull();

    // The draft itself arrives (a refetch) while the answer is still
    // pending.
    view.rerender(
      <EmailMessage {...props} draftMessages={[createMessage("draft-1")]} />,
    );
    expect(screen.queryByTestId("composer")).toBeNull();

    // The answer resolves: this is not the assistant's draft.
    view.rerender(
      <EmailMessage
        {...props}
        assistantDraftStatus={{ resolved: true, draftMessageId: null }}
        draftMessages={[createMessage("draft-1")]}
      />,
    );
    expect(screen.getByTestId("composer")).toBeTruthy();
  });

  it("keeps the person's decision when a draft's message id changes after an autosave, since its session id stays", () => {
    const props = {
      assistantDraftStatus: { resolved: false } as AssistantDraftStatus,
      draftMessages: [createMessage("autosave-draft")],
      expanded: true,
      message: createMessage("message-1"),
      onSendSuccess: vi.fn(),
      refetch: vi.fn(),
      showReplyButton: true,
    };
    const view = render(<EmailMessage {...props} />);
    // Unknown yet: closed. The person opens it themselves.
    fireEvent.click(screen.getByRole("button", { name: "Reply" }));
    expect(screen.getByTestId("composer")).toBeTruthy();

    // The open draft autosaves to a new provider message id; the session id
    // it was opened under is remembered as the same one.
    rememberReplacedDraftMessage(
      "account-1",
      "autosave-draft",
      "autosave-draft-v2",
    );
    view.rerender(
      <EmailMessage
        {...props}
        draftMessages={[createMessage("autosave-draft-v2")]}
      />,
    );

    expect(screen.getByTestId("composer")).toBeTruthy();
  });

  // Round 4 "what the tests miss" audit: Send/Discard/Pop-out on a draft that
  // opened by itself each decide it explicitly (decideDraft is called from
  // their own handlers), so they do not depend on the interaction listener's
  // timing at all. This locks that in for Send, which no earlier test covered.
  it("sending a draft that opened by itself decides it closed for good, even if a later answer names it the assistant's", () => {
    const props = {
      assistantDraftStatus: {
        resolved: true,
        draftMessageId: null,
      } as AssistantDraftStatus,
      draftMessages: [createMessage("draft-1")],
      expanded: true,
      message: createMessage("message-1"),
      onSendSuccess: vi.fn(),
      refetch: vi.fn(),
      showReplyButton: true,
    };
    const view = render(<EmailMessage {...props} />);
    expect(screen.getByTestId("composer")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(screen.queryByTestId("composer")).toBeNull();

    // A later answer naming this very draft as the assistant's must not
    // bring its composer back behind "Review draft reply".
    view.rerender(
      <EmailMessage
        {...props}
        assistantDraftStatus={{ resolved: true, draftMessageId: "draft-1" }}
      />,
    );
    expect(screen.queryByTestId("composer")).toBeNull();
  });

  // A pointer press is how a touch device records the same interaction a
  // mouse click does (pointerdown is part of the unified Pointer Events
  // spec), so a draft opened on a phone keeps the same "the person touched
  // it" guarantee as desktop.
  it("a pointer press alone (no typing) keeps a draft that opened by itself open, the same on a touch device as a mouse", () => {
    const props = {
      assistantDraftStatus: {
        resolved: true,
        draftMessageId: null,
      } as AssistantDraftStatus,
      draftMessages: [createMessage("draft-1")],
      expanded: true,
      message: createMessage("message-1"),
      onSendSuccess: vi.fn(),
      refetch: vi.fn(),
      showReplyButton: true,
    };
    const view = render(<EmailMessage {...props} />);
    const editor = screen.getByRole("textbox", { name: "Email message" });
    fireEvent.pointerDown(editor);

    view.rerender(
      <EmailMessage
        {...props}
        assistantDraftStatus={{ resolved: true, draftMessageId: "draft-1" }}
      />,
    );

    expect(screen.getByTestId("composer")).toBe(
      screen.queryByTestId("composer"),
    );
    expect(screen.getByTestId("composer")).toBeTruthy();
  });

  // Round 4 "what the tests miss" audit: the interaction listener is one
  // native DOM listener shared across every draft on the message, delegated
  // per-draft via each draft's own `[data-draft-wrapper-id]` wrapper. Typing
  // in one draft must not also mark its sibling draft as touched.
  it("two drafts on one message: typing in one does not mark the other as decided", () => {
    const props = {
      assistantDraftStatus: {
        resolved: true,
        draftMessageId: null,
      } as AssistantDraftStatus,
      draftMessages: [createMessage("draft-1"), createMessage("draft-2")],
      expanded: true,
      message: createMessage("message-1"),
      onSendSuccess: vi.fn(),
      refetch: vi.fn(),
      showReplyButton: true,
    };
    const view = render(<EmailMessage {...props} />);
    const editors = screen.getAllByRole("textbox", { name: "Email message" });
    expect(editors).toHaveLength(2);
    fireEvent.input(editors[0], { target: { value: "Thanks, got it" } });

    // A later answer names draft-2 as the assistant's: draft-1 (typed into)
    // must stay open regardless, and draft-2 (never touched) must still
    // close behind "Review draft reply" since the answer now names it.
    view.rerender(
      <EmailMessage
        {...props}
        assistantDraftStatus={{ resolved: true, draftMessageId: "draft-2" }}
      />,
    );

    const remainingEditors = screen.getAllByRole("textbox", {
      name: "Email message",
    });
    expect(remainingEditors).toHaveLength(1);
    expect(remainingEditors[0]).toBe(editors[0]);
  });
});

describe("EmailMessage reply all", () => {
  afterEach(cleanup);

  it("copies the other recipients and leaves the user out", () => {
    const message = createMessage("message-1");
    render(
      <EmailMessage
        expanded
        message={{
          ...message,
          headers: {
            ...message.headers,
            to: "user@example.com, Alex Kim <alex@example.com>",
            cc: "sam@example.com",
          },
        }}
        onSendSuccess={vi.fn()}
        refetch={vi.fn()}
        showReplyButton
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Reply all" }));

    const composer = screen.getByTestId("composer");
    expect(composer.dataset.to).toBe("sender@example.com");
    expect(composer.dataset.cc).toBe("sam@example.com, alex@example.com");
  });

  it("sends to the Reply-To address without copying it again", () => {
    const message = createMessage("message-1");
    render(
      <EmailMessage
        expanded
        message={{
          ...message,
          headers: {
            ...message.headers,
            "reply-to": "list@example.com",
            to: "user@example.com, list@example.com",
            cc: "sam@example.com",
          },
        }}
        onSendSuccess={vi.fn()}
        refetch={vi.fn()}
        showReplyButton
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Reply all" }));

    const composer = screen.getByTestId("composer");
    expect(composer.dataset.to).toBe("list@example.com");
    expect(composer.dataset.cc).toBe("sam@example.com");
  });

  it("is not offered when the user is the only other recipient", () => {
    render(
      <EmailMessage
        expanded
        message={createMessage("message-1")}
        onSendSuccess={vi.fn()}
        refetch={vi.fn()}
        showReplyButton
      />,
    );

    expect(screen.getByRole("button", { name: "Reply" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Reply all" })).toBeNull();
  });
});

describe("EmailMessage forward", () => {
  afterEach(cleanup);

  it.each([
    "button",
    "default",
  ] as const)("waits for the body before forwarding through %s", (entry) => {
    const refetch = vi.fn();
    const props = {
      expanded: true,
      message: createMessage("message-1"),
      onSendSuccess: vi.fn(),
      refetch,
      showReplyButton: true,
      defaultComposeMode:
        entry === "default" ? ("forward" as const) : undefined,
    };
    const { rerender } = render(
      <EmailMessage {...props} bodyAvailable={false} />,
    );
    if (entry === "button")
      fireEvent.click(screen.getByRole("button", { name: "Forward" }));
    expect(screen.queryByTestId("composer")).toBeNull();
    fireEvent.click(
      screen.getByRole("button", { name: "Load message to forward" }),
    );
    expect(refetch).toHaveBeenCalledOnce();
    rerender(<EmailMessage {...props} bodyAvailable />);
    expect(screen.getByTestId("composer").dataset.forwardedMessageId).toBe(
      "message-1",
    );
    expect(screen.getByTestId("composer").dataset.forwardedAttachments).toBe(
      "report.pdf",
    );
  });

  it("preserves an open unsent forward when the reader falls back to metadata", () => {
    const props = {
      expanded: true,
      message: createMessage("message-1"),
      onSendSuccess: vi.fn(),
      refetch: vi.fn(),
      showReplyButton: true,
      defaultComposeMode: "forward" as const,
    };
    const { rerender } = render(<EmailMessage {...props} />);
    const editor = screen.getByRole("textbox", {
      name: "Email message",
    }) as HTMLTextAreaElement;
    fireEvent.change(editor, { target: { value: "Unsent draft content" } });
    rerender(
      <EmailMessage
        {...props}
        bodyAvailable={false}
        message={{
          ...props.message,
          attachments: undefined,
          textHtml: undefined,
          textPlain: undefined,
        }}
      />,
    );
    expect(screen.getByRole("textbox", { name: "Email message" })).toBe(editor);
    expect(editor.value).toBe("Unsent draft content");
    expect(screen.getByTestId("composer").dataset.forwardedAttachments).toBe(
      "report.pdf",
    );
  });

  it("composes the forward against the thread it came from", () => {
    render(
      <EmailMessage
        expanded
        message={createMessage("message-1")}
        onSendSuccess={vi.fn()}
        refetch={vi.fn()}
        showReplyButton
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Forward" }));

    const composer = screen.getByTestId("composer");
    expect(composer.dataset.threadId).toBe("thread-1");
    // Outlook needs the source message to keep the forward in its conversation.
    expect(composer.dataset.forwardedMessageId).toBe("message-1");
    // The files travel with the forward, so the composer has to show them.
    expect(composer.dataset.forwardedAttachments).toBe("report.pdf");
  });
});

describe("EmailMessage header on a phone", () => {
  afterEach(cleanup);

  function renderMessage(props: { expanded: boolean }) {
    const message = createMessage("message-1");
    message.headers.to = "user@example.com, other@example.com";
    return render(
      <EmailMessage
        expanded={props.expanded}
        menu={
          <button
            aria-label="More message actions"
            className="max-md:min-h-11 max-md:min-w-11"
            type="button"
          />
        }
        message={message}
        onSendSuccess={vi.fn()}
        onToggle={vi.fn()}
        refetch={vi.fn()}
        showReplyButton
      />,
    );
  }

  it("gives each button of an open message a name and 44 px, with the rare ones under More", () => {
    const { container } = renderMessage({ expanded: true });
    const names = expectPhoneReadyButtons(container, "md");
    expect(names).toContain("Reply");
    expect(names).toContain("More message actions");
    expect(names).not.toContain("Reply all");
    expect(names).not.toContain("Forward");
  });

  it("changes over at the phone width of the app: Reply all and Forward move to More at 700 px", () => {
    const { container } = renderMessage({ expanded: true });
    const headerButtons = [
      ...container.querySelectorAll<HTMLElement>("button"),
    ].filter((button) =>
      ["Reply all", "Forward"].includes(button.textContent?.trim() ?? ""),
    );
    expect(headerButtons).toHaveLength(2);
    for (const button of headerButtons) {
      for (const width of [390, 640, 700, 767]) {
        expect(isShownAtWidth(button, width), `at ${width}`).toBe(false);
      }
      expect(isShownAtWidth(button, 768)).toBe(true);
    }
  });

  it.each([
    ["menu forward", "forward"],
    ["menu reply all", "reply"],
  ])("hands %s to the More menu, which opens the composer", (name, mode) => {
    function MoreMenu() {
      const actions = useMessageHeaderActions();
      return (
        <>
          <button onClick={actions.onReplyAll} type="button">
            menu reply all
          </button>
          <button onClick={actions.onForward} type="button">
            menu forward
          </button>
        </>
      );
    }
    const message = createMessage("message-1");
    message.headers.to = "user@example.com, other@example.com";
    render(
      <EmailMessage
        expanded
        menu={<MoreMenu />}
        message={message}
        onSendSuccess={vi.fn()}
        refetch={vi.fn()}
        showReplyButton
      />,
    );
    fireEvent.click(screen.getByRole("button", { name }));
    expect(screen.getByTestId("composer").textContent).toContain(mode);
  });

  it("shows no icon row on a closed message, so its text has room", () => {
    const { container } = renderMessage({ expanded: false });
    const names = expectPhoneReadyButtons(container, "md");
    expect(names).not.toContain("Reply");
    expect(names).not.toContain("More message actions");
  });
});

function createMessage(id: string) {
  return {
    date: "2026-01-01T00:00:00.000Z",
    headers: {
      date: "2026-01-01T00:00:00.000Z",
      from: "sender@example.com",
      subject: "Subject",
      to: "user@example.com",
    },
    attachments: [
      {
        attachmentId: "attachment-1",
        filename: "report.pdf",
        mimeType: "application/pdf",
        size: 1024,
        headers: {
          "content-description": "",
          "content-id": "",
          "content-transfer-encoding": "base64",
        },
      },
    ],
    historyId: "history-1",
    id,
    inline: [],
    snippet: "Preview",
    subject: "Subject",
    textPlain: "Message body",
    threadId: "thread-1",
  } as ThreadMessage;
}
