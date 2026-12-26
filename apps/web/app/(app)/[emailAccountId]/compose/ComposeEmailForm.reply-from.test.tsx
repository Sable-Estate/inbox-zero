// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { forwardRef, useImperativeHandle, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearLocalReplyDrafts,
  createReplyDraftWriter,
  getReplyDraft,
} from "@/utils/mail-engine/reply-drafts";
import { ComposeEmailForm } from "./ComposeEmailForm";

const mocks = vi.hoisted(() => ({
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
  queueReaderEmail: vi.fn(),
  saveComposeDraft: vi.fn(),
  editor: {
    html: "",
    mounts: 0,
    replaceSignature: vi.fn(() => true),
  },
}));
const { editor } = mocks;

const SIGNATURES: Record<string, string> = {
  "acc-1": "<p>SIG-A</p>",
  "acc-2": "<p>SIG-B</p>",
};
const ADDRESSES: Record<string, unknown[]> = {
  "acc-1": [
    { email: "a@example.test", isDefault: true, name: "A" },
    { email: "a-alias@example.test", isDefault: false, name: "A alias" },
  ],
  "acc-2": [
    { email: "b@example.test", isDefault: true, name: "B" },
    { email: "b-alias@example.test", isDefault: false, name: "B alias" },
  ],
};

vi.mock("@/utils/actions/email-account-cookie", () => ({}));
vi.mock("@/components/Toast", () => ({
  toastError: mocks.toastError,
  toastSuccess: mocks.toastSuccess,
}));
vi.mock("@/providers/EmailAccountProvider", () => ({
  useAccount: () => ({
    emailAccountId: "acc-1",
    provider: "google",
    userEmail: "a@example.test",
  }),
}));
vi.mock("@/hooks/useAccounts", () => ({
  useAccounts: () => ({ data: undefined }),
}));
vi.mock("@/hooks/useEmailAccountFull", () => ({
  useEmailAccountFull: () => ({
    data: { email: "a@example.test" },
    error: undefined,
    isLoading: false,
  }),
}));
vi.mock("swr", () => ({
  default: (key: unknown) => {
    if (!Array.isArray(key)) return { data: undefined, mutate: vi.fn() };
    const [path, id] = key as [string, string];
    const data = path.includes("signature")
      ? {
          signatureHtml: SIGNATURES[id],
          footerHtml: "",
          signatures: [],
          ravenDriveReady: false,
        }
      : { addresses: ADDRESSES[id] };
    return { data, error: undefined, mutate: vi.fn(async () => undefined) };
  },
  useSWRConfig: () => ({ mutate: vi.fn(async () => undefined) }),
}));
vi.mock("@/hooks/useDisplayedEmail", () => ({
  useDisplayedEmail: () => ({ showEmail: vi.fn() }),
}));
vi.mock("@/hooks/useHiddenDraftMessageIds", () => ({
  hideSendingDraftMessages: vi.fn(() => () => {}),
  upcomingScheduledEmailsKey: () => ["upcoming"],
}));
vi.mock("@/hooks/useDraftSaveInFlight", () => ({
  startDraftSave: () => () => {},
}));
vi.mock("@/hooks/useProviderDraftAutosave", () => ({
  DraftAutosaveHaltedError: Error,
  useProviderDraftAutosave: () => ({
    capture: () => {},
    stop: async () => undefined,
    resume: () => {},
    error: undefined,
  }),
}));
vi.mock("@/utils/mail-engine/MailEngineHost", () => ({
  MailCoverageGate: ({ children }: { children: React.ReactNode }) => children,
  useMailEngineDemand: () => {},
}));
vi.mock("@inboxzero/mail-react/MailEngineProvider", () => ({
  useOptionalMailClient: () => ({}),
}));
vi.mock("@/utils/mail-engine/active-client", () => ({
  getActiveMailClient: () => ({}),
}));
vi.mock("@/lib/shortcuts/ShortcutsProvider", () => ({
  ShortcutsProvider: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock("@/lib/shortcuts/useShortcuts", () => ({ useShortcuts: () => {} }));
vi.mock("@/components/Tooltip", () => ({
  Tooltip: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock("@/components/voice/VoiceInput", () => ({ VoiceInput: () => null }));
vi.mock("./useComposeSnippets", () => ({
  useComposeSnippets: () => ({
    onSlashKeyDown: () => false,
    onSlashTrigger: () => {},
    toolbar: null,
  }),
}));
vi.mock("./SendWarningsDialog", () => ({ SendWarningsDialog: () => null }));
vi.mock("./ComposeSignaturePicker", () => ({
  ComposeSignaturePicker: () => null,
}));
vi.mock("./DeliveryOptions", () => ({ DeliveryOptions: () => null }));
vi.mock("./ComposeAttachButton", () => ({ ComposeAttachButton: () => null }));
vi.mock("./ComposeAttachmentList", () => ({
  ComposeAttachmentList: () => null,
}));
vi.mock("./RavenDrivePickerDialog", () => ({
  RavenDrivePickerDialog: () => null,
}));
// The address field itself needs the contact network; the header around it
// is the real one.
vi.mock("./ComposeContactRecipientField", () => ({
  ComposeContactRecipientField: ({
    name,
    selectedRecipients,
  }: {
    name: string;
    selectedRecipients: string;
  }) => (
    <output data-testid={`recipients-${name}`}>{selectedRecipients}</output>
  ),
}));
// A native select stands in for the popover; options and handlers are the
// header's own.
vi.mock("@/components/ui/select", () => ({
  Select: ({
    value,
    onValueChange,
    disabled,
    children,
  }: {
    value: string;
    onValueChange: (value: string) => void;
    disabled?: boolean;
    children: React.ReactNode;
  }) => (
    <select
      aria-label="From"
      disabled={disabled}
      onChange={(event) => onValueChange(event.target.value)}
      value={value}
    >
      {children}
    </select>
  ),
  SelectTrigger: () => null,
  SelectValue: () => null,
  SelectContent: ({ children }: { children: React.ReactNode }) => children,
  SelectItem: ({
    value,
    disabled,
    children,
  }: {
    value: string;
    disabled?: boolean;
    children: React.ReactNode;
  }) => (
    <option disabled={disabled} value={value}>
      {children}
    </option>
  ),
}));
vi.mock("@inboxzero/email-editor/web", () => ({
  EmailEditor: forwardRef(function FakeEditor(
    props: {
      initialHtml: string;
      onStateChange: (state: unknown) => void;
    },
    ref,
  ) {
    useState(() => {
      editor.mounts++;
      editor.html = props.initialHtml;
      queueMicrotask(() =>
        props.onStateChange({
          inlineContentIds: [],
          mode: "edited",
          preservedBlockIds: [],
        }),
      );
    });
    useImperativeHandle(ref, () => ({
      getValue: () => ({
        editableHtml: editor.html,
        inlineContentIds: [],
        mode: "edited",
        preservedBlockIds: [],
      }),
      insertQuote: () => true,
      replaceSignature: editor.replaceSignature,
      insertText: () => true,
      insertInlineImage: () => true,
      removeInlineImage: () => true,
    }));
    return <div data-testid="editor">{props.initialHtml}</div>;
  }),
}));
vi.mock("@/utils/actions/mail", () => ({
  saveComposeDraftAction: (...args: unknown[]) =>
    mocks.saveComposeDraft(...args),
  updateDraftAction: async () => ({ data: { status: "ok" } }),
}));
vi.mock("./follow-provider-draft-message", () => ({
  followProviderDraftMessage: async () => undefined,
}));
vi.mock("./send-draft-reference", () => ({
  resolveSendDraftId: async (draftId?: string) => ({
    draftId,
    replacesUnconfirmedDraft: false,
  }),
}));
vi.mock("./queued-reply", () => ({
  queueReaderEmail: (...args: unknown[]) => mocks.queueReaderEmail(...args),
  waitForReaderEmailSettlement: vi.fn(),
  READER_EMAIL_SETTLEMENT_TIMEOUT_MS: 30_000,
}));
vi.mock("./undo-send", () => ({
  beginUndoSend: vi.fn(),
  finishUndoSendToast: vi.fn(),
}));
vi.mock("@/utils/email/outgoing-inline-images", () => ({
  publishOutgoingInlineImages: vi.fn(),
}));
vi.mock("@/utils/actions/scheduled-email", () => ({
  scheduleEmailAction: vi.fn(),
}));
vi.mock("./upload-draft-attachment", () => ({
  uploadDraftAttachment: vi.fn(),
  removeDraftAttachment: vi.fn(),
  forgetAttachedFiles: vi.fn(),
  resolveDraftId: vi.fn(),
  readDraftAttachmentBytes: async () => null,
  fetchDraftAttachments: async () => null,
}));

const identity = {
  emailAccountId: "acc-1",
  threadId: "t1",
  messageId: "reply:m1",
};
const accounts = (disconnectedAt: string | null = null): never[] =>
  [
    {
      id: "acc-1",
      email: "a@example.test",
      name: "A",
      account: { provider: "google", disconnectedAt: null },
    },
    {
      id: "acc-2",
      email: "b@example.test",
      name: "B",
      account: { provider: "microsoft", disconnectedAt },
    },
  ] as never[];
const replyingToEmail = {
  threadId: "t1",
  messageId: "m1",
  headerMessageId: "<h1@example.test>",
  references: "<r0@example.test>",
  answered: {
    headerMessageId: "<h1@example.test>",
    references: "<r0@example.test>",
  },
  subject: "Re: Hello",
  to: "them@example.test",
  fromHint: "a@example.test",
};

function Harness({
  fromAccounts = accounts(),
  reply = replyingToEmail,
}: {
  fromAccounts?: ReturnType<typeof accounts>;
  reply?: Record<string, unknown>;
}) {
  return (
    <ComposeEmailForm
      draftKeyMessageId="m1"
      draftMode="reply"
      draftSessionId="reply:m1"
      fromAccounts={fromAccounts}
      layout="window"
      onSuccess={vi.fn()}
      replyingToEmail={reply as typeof replyingToEmail}
    />
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  clearLocalReplyDrafts();
  editor.mounts = 0;
  Object.defineProperty(window.navigator, "onLine", {
    configurable: true,
    value: true,
  });
  mocks.queueReaderEmail.mockResolvedValue({
    status: "sent",
    messageId: "sent-1",
    threadId: "t1",
  });
});

afterEach(() => {
  cleanup();
});

async function openForm(props: Parameters<typeof Harness>[0] = {}) {
  const view = render(<Harness {...props} />);
  await waitFor(() => expect(editor.mounts).toBe(1));
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: /Draft/ }));
  });
  return view;
}

const picker = () => screen.getByLabelText("From") as HTMLSelectElement;
const sendButton = () =>
  screen.getByRole("button", { name: "Send" }) as HTMLButtonElement;
const savedValues = async () => (await getReplyDraft(identity))?.content;

async function choose(value: string) {
  await act(async () => {
    fireEvent.change(picker(), { target: { value } });
  });
}

describe("From is a choice in a reply", () => {
  it("1 to 2 to 1 changes From in the open form, with no remount and no request", async () => {
    await openForm();
    await choose("account:acc-2");

    await waitFor(async () =>
      expect((await savedValues())?.values.sendFrom).toEqual({
        emailAccountId: "acc-2",
        headerMessageId: "<h1@example.test>",
        references: "<r0@example.test>",
      }),
    );
    expect((await savedValues())?.values.from).toBeUndefined();
    expect(picker().value).toBe("alias:b@example.test");
    expect(editor.mounts).toBe(1);
    expect(mocks.saveComposeDraft).not.toHaveBeenCalled();

    await choose("account:acc-1");
    await waitFor(async () =>
      expect((await savedValues())?.values.sendFrom).toBeUndefined(),
    );
    expect(picker().value).toBe("alias:a@example.test");
    expect((await savedValues())?.values.from).toContain("a@example.test");
    expect(editor.mounts).toBe(1);
  });

  it("replaces the signature, but leaves an edited one", async () => {
    editor.replaceSignature.mockClear();
    await openForm();
    editor.html = `<p>Hi</p>${SIGNATURES["acc-1"]}`;
    await choose("account:acc-2");
    await waitFor(() =>
      expect(editor.replaceSignature).toHaveBeenCalledWith("<p>SIG-B</p>"),
    );

    editor.replaceSignature.mockClear();
    editor.html = "<p>Hi</p><p>my own signature</p>";
    await choose("account:acc-1");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(editor.replaceSignature).not.toHaveBeenCalled();
  });

  it("closed and opened again, the choice is still there", async () => {
    const first = await openForm();
    await choose("account:acc-2");
    await waitFor(async () =>
      expect((await savedValues())?.values.sendFrom?.emailAccountId).toBe(
        "acc-2",
      ),
    );
    first.unmount();
    editor.mounts = 0;

    await openForm();
    expect(picker().value).toBe("alias:b@example.test");
  });

  it("sends from the press with the home mailbox holding the letter", async () => {
    await openForm();
    await choose("account:acc-2");
    await act(async () => {
      fireEvent.click(sendButton());
    });
    await waitFor(() => expect(mocks.queueReaderEmail).toHaveBeenCalled());
    const call = mocks.queueReaderEmail.mock.calls[0][0];
    expect(call.emailAccountId).toBe("acc-1");
    expect(call.email.sendFrom).toEqual({
      emailAccountId: "acc-2",
      headerMessageId: "<h1@example.test>",
      references: "<r0@example.test>",
    });
    expect(call.email.from).toBeUndefined();
    expect(call.threadId).toBe("t1");
    expect(mocks.toastSuccess).toHaveBeenCalledWith({
      description: "Sent from b@example.test",
    });
  });

  it("cannot change From while the letter is being sent", async () => {
    let finish!: (value: unknown) => void;
    mocks.queueReaderEmail.mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    await openForm();
    await act(async () => {
      fireEvent.click(sendButton());
    });
    await waitFor(() => expect(picker().disabled).toBe(true));
    await choose("account:acc-2");
    expect(
      mocks.queueReaderEmail.mock.calls[0][0].email.sendFrom,
    ).toBeUndefined();
    finish({ status: "sent", messageId: "s", threadId: "t1" });
  });

  it("stops before sending when the chosen mailbox needs a new sign-in", async () => {
    await createReplyDraftWriter(identity).save({
      values: {
        to: "them@example.test",
        subject: "Re: Hello",
        sendFrom: { emailAccountId: "acc-2" },
      },
      draft: {
        editableHtml: "<p>Hi</p>",
        mode: "edited",
        quotedHtml: "",
        signatureHtml: "",
      },
      preservedBlocks: [],
      attachments: [],
    });
    await openForm({ fromAccounts: accounts("2026-12-01T00:00:00.000Z") });
    await act(async () => {
      fireEvent.click(sendButton());
    });
    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith({
        description: "Sign in to b@example.test again to send from it.",
      }),
    );
    expect(mocks.queueReaderEmail).not.toHaveBeenCalled();
  });

  it("never sends silently from home when the chosen mailbox is gone", async () => {
    await createReplyDraftWriter(identity).save({
      values: {
        to: "them@example.test",
        subject: "Re: Hello",
        sendFrom: { emailAccountId: "acc-gone" },
      },
      draft: {
        editableHtml: "<p>Hi</p>",
        mode: "edited",
        quotedHtml: "",
        signatureHtml: "",
      },
      preservedBlocks: [],
      attachments: [],
    });
    await openForm();
    await act(async () => {
      fireEvent.click(sendButton());
    });
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalled());
    expect(mocks.queueReaderEmail).not.toHaveBeenCalled();
  });

  it("a send that fails when the letter leaves keeps the reply for another try", async () => {
    mocks.queueReaderEmail.mockResolvedValue({
      status: "failed",
      error: new Error("Sign in to b@example.test again to send from it."),
      ownsNotification: true,
    });
    await openForm();
    await choose("account:acc-2");
    await waitFor(async () =>
      expect((await savedValues())?.values.sendFrom).toBeDefined(),
    );
    const before = await savedValues();
    await act(async () => {
      fireEvent.click(sendButton());
    });
    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith({
        description: "Sign in to b@example.test again to send from it.",
      }),
    );
    await waitFor(async () => {
      const after = await savedValues();
      expect(after?.values.sendFrom?.emailAccountId).toBe("acc-2");
      expect(after?.requestId).not.toBe(before?.requestId);
      expect(after?.deliveryPath).toBeUndefined();
    });
  });

  it("never saves another mailbox's alias, or the choice, to the home draft", async () => {
    mocks.saveComposeDraft.mockResolvedValue({
      data: {
        draftId: "home-draft-1",
        messageId: "m-saved",
        sessionSent: false,
      },
    });
    await openForm();
    await choose("alias:a-alias@example.test");
    await choose("account:acc-2");
    await act(async () => {
      fireEvent.change(screen.getByTestId("compose-attachments-input"), {
        target: {
          files: [new File(["abc"], "a.txt", { type: "text/plain" })],
        },
      });
    });
    await waitFor(() => expect(mocks.saveComposeDraft).toHaveBeenCalled());
    const [homeId, saved] = mocks.saveComposeDraft.mock.calls[0];
    expect(homeId).toBe("acc-1");
    expect(saved.content.from).toBeUndefined();
    expect(saved.content).not.toHaveProperty("sendFrom");
  });

  it("offers no other mailbox for a forward or with one mailbox", async () => {
    const forward = await openForm({
      reply: { ...replyingToEmail, forwardedMessageId: "m9" },
    });
    expect(screen.queryByRole("option", { name: "B" })).toBeNull();
    forward.unmount();
    editor.mounts = 0;

    await openForm({ fromAccounts: accounts().slice(0, 1) });
    expect(screen.queryByRole("option", { name: "B" })).toBeNull();
  });
});
