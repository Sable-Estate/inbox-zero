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
import {
  ComposeModalProvider,
  useComposeModal,
} from "@/providers/ComposeModalProvider";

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

vi.mock("next/navigation", () => ({
  usePathname: () => "/acc-1/mail",
  useSearchParams: () => new URLSearchParams("accountScope=all"),
}));
// The provider tests look at what it hands the new-message form; the form
// itself is exercised directly above them.
vi.mock("./ComposeEmailFormLazy", () => ({
  preloadComposeEmailForm: () => {},
  ComposeEmailFormLazy: (props: {
    draftSessionId?: string;
    defaultFromAccountId?: string;
    addRecipients?: string[];
    onRecipientsAdded?: () => void;
  }) => (
    <div
      data-add={props.addRecipients?.join(",") ?? ""}
      data-from={props.defaultFromAccountId ?? ""}
      data-session={props.draftSessionId}
      data-testid="form"
    >
      <button onClick={props.onRecipientsAdded} type="button">
        consume
      </button>
    </div>
  ),
}));

const identity = {
  emailAccountId: "acc-1",
  threadId: "compose:new-message",
  messageId: "compose:new-message",
};

beforeEach(() => {
  vi.clearAllMocks();
  clearLocalReplyDrafts();
  window.sessionStorage.clear();
  editor.mounts = 0;
  editor.html = "";
  Object.defineProperty(window.navigator, "onLine", {
    configurable: true,
    value: true,
  });
});

afterEach(() => {
  cleanup();
});

function Harness({ initial }: { initial?: string[] }) {
  const [request, setRequest] = useState(initial);
  return (
    <>
      <button
        onClick={() => setRequest(["new@example.test", "one@example.test"])}
        type="button"
      >
        add
      </button>
      <ComposeEmailForm
        addRecipients={request}
        draftSessionId="compose:new-message"
        layout="window"
        onRecipientsAdded={() => setRequest(undefined)}
        onSuccess={vi.fn()}
      />
    </>
  );
}

const toField = () => screen.getByTestId("recipients-to").textContent;

async function mountForm(initial?: string[]) {
  render(<Harness initial={initial} />);
  await waitFor(() => expect(editor.mounts).toBe(1));
  await screen.findByTestId("recipients-to");
}

const selection = ["one@example.test", "Two <two@example.test>"];

describe("a new message opened with recipients", () => {
  it("composer closed: opens with the selection in To", async () => {
    await mountForm(selection);
    await waitFor(() =>
      expect(toField()).toBe("one@example.test, Two <two@example.test>"),
    );
  });

  it("composer already open: appends the selection, once each", async () => {
    await mountForm();
    expect(toField()).toBe("");
    await act(async () => {
      fireEvent.click(screen.getByText("add"));
    });
    await waitFor(() =>
      expect(toField()).toBe("new@example.test, one@example.test"),
    );
    await act(async () => {
      fireEvent.click(screen.getByText("add"));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(toField()).toBe("new@example.test, one@example.test");
  });

  it("saved draft: appends to its To and keeps its subject and body", async () => {
    await createReplyDraftWriter(identity).save({
      values: { to: "Kept <kept@example.test>", subject: "Kept subject" },
      draft: {
        editableHtml: "<p>Kept body</p>",
        mode: "edited",
        quotedHtml: "",
        signatureHtml: "",
      },
      preservedBlocks: [],
      attachments: [],
    });
    await mountForm(["KEPT@example.test", "one@example.test"]);
    await waitFor(() =>
      expect(toField()).toBe("Kept <kept@example.test>, one@example.test"),
    );
    expect(editor.html).toBe("<p>Kept body</p>");
    await waitFor(async () =>
      expect((await getReplyDraft(identity))?.content?.values).toMatchObject({
        to: "Kept <kept@example.test>, one@example.test",
        subject: "Kept subject",
      }),
    );
  });
});

function ProviderHarness({ onReturn }: { onReturn?: () => void }) {
  const { onOpen, openComposeTo, popOutReply } = useComposeModal();
  return (
    <>
      <button
        onClick={() => openComposeTo(["one@example.test"], "acc-2")}
        type="button"
      >
        write
      </button>
      <button onClick={onOpen} type="button">
        new
      </button>
      <button
        onClick={() =>
          popOutReply({
            emailAccountId: "acc-1",
            draftSessionId: "reply:m1",
            draftKeyMessageId: "m1",
            draftMode: "reply",
            replyingToEmail: { subject: "Re: Hello" } as never,
            onReturn,
          })
        }
        type="button"
      >
        popout
      </button>
    </>
  );
}

function renderProvider(onReturn?: () => void) {
  return render(
    <ComposeModalProvider>
      <ProviderHarness onReturn={onReturn} />
    </ComposeModalProvider>,
  );
}

const click = (name: string) =>
  act(async () => {
    fireEvent.click(screen.getByText(name));
  });

describe("openComposeTo", () => {
  it("All accounts, no draft in progress: sends from the thread's account", async () => {
    renderProvider();
    await click("write");
    const form = await screen.findByTestId("form");
    expect(form.dataset.from).toBe("acc-2");
    expect(form.dataset.add).toBe("one@example.test");
    expect(form.dataset.session).toBe("compose:new-message");
  });

  it("popped-out reply open: it returns to its thread and the new message opens", async () => {
    const onReturn = vi.fn();
    renderProvider(onReturn);
    await click("popout");
    expect((await screen.findByTestId("form")).dataset.session).toBe(
      "reply:m1",
    );
    await click("write");
    expect(onReturn).toHaveBeenCalledTimes(1);
    const form = await screen.findByTestId("form");
    expect(form.dataset.session).toBe("compose:new-message");
    expect(form.dataset.add).toBe("one@example.test");
  });

  it("composer closed before the form took the request: a later new message has none", async () => {
    renderProvider();
    await click("write");
    await screen.findByTestId("form");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Close compose" }));
    });
    await waitFor(() => expect(screen.queryByTestId("form")).toBeNull());
    await click("new");
    expect((await screen.findByTestId("form")).dataset.add).toBe("");
  });
});
