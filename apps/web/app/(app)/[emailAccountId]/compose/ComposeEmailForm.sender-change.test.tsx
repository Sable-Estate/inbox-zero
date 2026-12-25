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
  getComposeAttachmentSession,
  getOrCreateComposeAttachmentSession,
  getSessionProviderDraftId,
  registerSessionAttachments,
} from "./compose-attachment-session";
import {
  clearReplySender,
  getReplySender,
  getReplySenderKey,
  setReplySender,
} from "./reply-sender-store";
import { ComposeEmailForm } from "./ComposeEmailForm";
import { replyFromOtherMailbox } from "./reply-from-mailbox";

type Listed = {
  id: string;
  filename: string;
  mimeType: string;
  size: number;
  disposition: "attachment" | "inline";
};

const mocks = vi.hoisted(() => ({
  toastError: vi.fn(),
  queueReaderEmail: vi.fn(),
  moveDraft: vi.fn(),
  driveFetch: vi.fn(),
  resolveDraftId: vi.fn(),
  editor: {
    html: "",
    props: undefined as
      | undefined
      | { onStateChange: (state: unknown) => void; initialHtml: string },
  },
  backend: {
    drafts: new Map<string, Listed[]>(),
    nextId: 1,
    listFails: false,
    deleted: new Set<string>(),
    outlookIds: false,
    local: new Map<string, unknown>(),
  },
}));
const { backend, editor } = mocks;

vi.mock("@/utils/actions/email-account-cookie", () => ({}));
vi.mock("@/components/Toast", () => ({
  toastError: mocks.toastError,
  toastSuccess: vi.fn(),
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
  useEmailAccountFull: (id?: string) => ({
    data: { email: id === "acc-2" ? "b@example.test" : "a@example.test" },
    error: undefined,
    isLoading: false,
  }),
}));
vi.mock("swr", () => ({
  default: (key: unknown) => ({
    data: JSON.stringify(key).includes("signature")
      ? {
          signatureHtml: "",
          footerHtml: "",
          signatures: [],
          ravenDriveReady: true,
        }
      : { addresses: [] },
    error: undefined,
    mutate: vi.fn(async () => undefined),
  }),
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
vi.mock("@/hooks/useLocalReplyDraft", () => ({
  useLocalReplyDraft: (identity?: {
    emailAccountId: string;
    threadId: string;
    messageId: string;
  }) => ({
    draft: identity ? backend.local.get(localKey(identity)) : undefined,
    isLoading: false,
    error: undefined,
  }),
}));
vi.mock("@/hooks/useReplyDraftPersistence", () => ({
  useReplyDraftPersistence: ({
    identity,
    getContent,
  }: {
    identity?: { emailAccountId: string; threadId: string; messageId: string };
    getContent: () => unknown;
  }) => {
    const capture = () => {
      const content = getContent();
      if (identity && content)
        backend.local.set(localKey(identity), {
          ...identity,
          revision: 1,
          content,
          updatedAt: 1,
        });
    };
    return {
      capture,
      flush: async () => {
        capture();
        return true;
      },
      clear: async () => {
        if (identity) backend.local.delete(localKey(identity));
      },
      saveError: "",
    };
  },
}));
vi.mock("@/utils/mail-engine/reply-drafts", () => ({
  getReplyDraft: async (identity: {
    emailAccountId: string;
    threadId: string;
    messageId: string;
  }) => backend.local.get(localKey(identity)),
  getDraftSessionMessageIds: () => [],
  forgetReplyDraftProvider: async () => undefined,
  updateReplyDraftProviderState: async (
    identity: { emailAccountId: string; threadId: string; messageId: string },
    _requestId: string,
    draftId?: string,
  ) => {
    const stored = backend.local.get(localKey(identity)) as
      | { content?: { providerDraftId?: string } }
      | undefined;
    if (draftId && stored?.content) stored.content.providerDraftId = draftId;
    return stored?.content?.providerDraftId;
  },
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
vi.mock("@/utils/mail-engine/discard-mailbox-draft", () => ({
  discardMailboxDraft: vi.fn(),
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
vi.mock("./DeliveryOptions", () => ({
  DeliveryOptions: ({ disabled }: { disabled: boolean }) => (
    <button data-testid="send-later" disabled={disabled} type="button" />
  ),
}));
vi.mock("./ComposeAttachButton", () => ({
  ComposeAttachButton: ({ disabled }: { disabled: boolean }) => (
    <button data-testid="attach" disabled={disabled} type="button" />
  ),
}));
vi.mock("./ComposeAttachmentList", () => ({
  ComposeAttachmentList: ({
    attachments,
    onRemove,
  }: {
    attachments: { id: string; filename: string; status: string }[];
    onRemove: (attachment: unknown) => void;
  }) => (
    <ul data-testid="files">
      {attachments.map((attachment) => (
        <li key={attachment.id}>
          {attachment.filename}|{attachment.status}
          <button
            onClick={() => onRemove(attachment)}
            type="button"
            data-testid={`remove-${attachment.filename}`}
          />
        </li>
      ))}
    </ul>
  ),
}));
vi.mock("./RavenDrivePickerDialog", () => ({
  RavenDrivePickerDialog: ({
    onAttach,
    isFileAttached,
  }: {
    onAttach: (items: unknown[]) => void;
    isFileAttached: (item: unknown) => boolean;
  }) => (
    <>
      <button
        data-testid="attach-drive"
        onClick={() =>
          onAttach([{ id: "drive-1", name: "d.txt", kind: "file", size: 3 }])
        }
        type="button"
      />
      <span data-testid="drive-marked">
        {String(isFileAttached({ id: "drive-1", name: "d.txt", size: 3 }))}
      </span>
    </>
  ),
}));
vi.mock("./ComposeHeaderFields", () => ({
  ComposeHeaderFields: ({
    fromAccounts,
    selectedEmailAccountId,
    onSelectEmailAccount,
    sendAsDisabled,
  }: {
    fromAccounts?: { id: string }[];
    selectedEmailAccountId: string;
    onSelectEmailAccount: (id: string) => void;
    sendAsDisabled: boolean;
  }) => (
    <div data-testid="from" data-account={selectedEmailAccountId}>
      {fromAccounts?.map((account) => (
        <button
          data-testid={`from-${account.id}`}
          disabled={sendAsDisabled}
          key={account.id}
          onClick={() => onSelectEmailAccount(account.id)}
          type="button"
        />
      ))}
    </div>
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
    editor.props = props;
    useState(() => {
      editor.html = props.initialHtml;
    });
    useImperativeHandle(ref, () => ({
      getValue: () => ({
        editableHtml: editor.html,
        inlineContentIds: [],
        mode: "edited",
        preservedBlockIds: [],
      }),
      insertQuote: () => true,
      replaceSignature: () => true,
      insertText: () => true,
      insertInlineImage: () => true,
      removeInlineImage: () => true,
    }));
    useState(() => {
      queueMicrotask(() =>
        props.onStateChange({
          inlineContentIds: [],
          mode: "edited",
          preservedBlockIds: [],
        }),
      );
    });
    return <div data-testid="editor">{props.initialHtml}</div>;
  }),
}));
vi.mock("@/utils/fetch", () => ({
  fetchWithAccount: (args: unknown) => mocks.driveFetch(args),
}));
vi.mock("@/utils/actions/move-compose-draft", () => ({
  moveComposeDraftAction: (...args: unknown[]) => mocks.moveDraft(...args),
}));
vi.mock("@/utils/actions/mail", () => ({
  saveComposeDraftAction: async () => {
    const draftId = `acc-1-draft-${backend.nextId++}`;
    backend.drafts.set(draftId, []);
    return { data: { draftId, messageId: "m-saved", sessionSent: false } };
  },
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
  uploadDraftAttachment: async ({
    draftId,
    attachment,
  }: {
    draftId: string;
    attachment: Listed;
  }) => {
    const id = `${draftId}-up-${backend.nextId++}`;
    const list = backend.drafts.get(draftId) ?? [];
    list.push({ ...attachment, id });
    backend.drafts.set(draftId, list);
    return { attachmentId: id, messageId: "m", attachments: [...list] };
  },
  removeDraftAttachment: async ({
    draftId,
    attachmentId,
  }: {
    draftId: string;
    attachmentId: string;
  }) => {
    const list = (backend.drafts.get(draftId) ?? []).filter(
      (item) => item.id !== attachmentId,
    );
    backend.drafts.set(draftId, list);
    return { messageId: "m", attachments: [...list] };
  },
  forgetAttachedFiles: vi.fn(),
  resolveDraftId: (...args: unknown[]) => mocks.resolveDraftId(...args),
  readDraftAttachmentBytes: async () => null,
  fetchDraftAttachments: async ({ draftId }: { draftId: string }) => {
    if (backend.listFails) throw new Error("offline");
    if (backend.deleted.has(draftId) || !backend.drafts.has(draftId))
      return null;
    return { attachments: [...(backend.drafts.get(draftId) ?? [])] };
  },
}));

function localKey(identity: {
  emailAccountId: string;
  threadId: string;
  messageId: string;
}) {
  return `${identity.emailAccountId}:${identity.threadId}:${identity.messageId}`;
}

const SENDER_KEY = getReplySenderKey("acc-1", "reply:m1");
const fromAccounts = [
  { id: "acc-1", email: "a@example.test", account: { provider: "google" } },
  { id: "acc-2", email: "b@example.test", account: { provider: "microsoft" } },
] as never;
const replyingToEmail = {
  threadId: "t1",
  messageId: "m1",
  headerMessageId: "<h1@example.test>",
  subject: "Re: Hello",
  to: "them@example.test",
  fromHint: "a@example.test",
};

let moveGate: Promise<void> | undefined;
let driveBodies: { push: (text: string) => void; finish: () => void }[] = [];
const onSuccess = vi.fn();

function Harness({
  layout = "default",
  reopened,
}: {
  layout?: "default" | "window";
  reopened?: { providerDraftMessageId: string };
}) {
  return (
    <ComposeEmailForm
      providerDraftMessageId={reopened?.providerDraftMessageId}
      defaultFromAccountId={getReplySender(SENDER_KEY)}
      draftKeyMessageId="m1"
      draftMode="reply"
      draftSessionId="reply:m1"
      fromAccounts={fromAccounts}
      layout={layout}
      onRestore={(id) => setReplySender(SENDER_KEY, id)}
      onSenderFixed={(id) => setReplySender(SENDER_KEY, id)}
      onSuccess={onSuccess}
      replyingToEmail={{
        ...replyingToEmail,
        ...(reopened ? { draftHasAttachments: true } : {}),
      }}
    />
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  replyFromOtherMailbox.enabled = true;
  mocks.resolveDraftId.mockResolvedValue(undefined);
  backend.drafts.clear();
  backend.local.clear();
  backend.deleted.clear();
  backend.nextId = 1;
  backend.listFails = false;
  backend.outlookIds = false;
  moveGate = undefined;
  driveBodies = [];
  window.sessionStorage.clear();
  clearReplySender(SENDER_KEY);
  Object.defineProperty(window.navigator, "onLine", {
    configurable: true,
    value: true,
  });
  mocks.queueReaderEmail.mockResolvedValue({
    status: "sent",
    messageId: "sent-1",
    threadId: "t1",
  });
  mocks.moveDraft.mockImplementation(
    async (
      _from: string,
      args: { draftId: string; targetEmailAccountId: string },
    ) => {
      await moveGate;
      const files = backend.drafts.get(args.draftId) ?? [];
      const targetDraftId = `${args.targetEmailAccountId}-draft-${backend.nextId++}`;
      backend.drafts.set(
        targetDraftId,
        files.map((file, index) => ({
          ...file,
          id: backend.outlookIds ? `${targetDraftId}-f${index}` : file.id,
        })),
      );
      backend.drafts.delete(args.draftId);
      return { data: { targetDraftId, failedAttachments: [] } };
    },
  );
  mocks.driveFetch.mockImplementation(
    async ({ init }: { init: RequestInit }) => {
      let controller!: ReadableStreamDefaultController<Uint8Array>;
      const stream = new ReadableStream<Uint8Array>({
        start(c) {
          controller = c;
          init.signal?.addEventListener("abort", () =>
            c.error(new DOMException("aborted", "AbortError")),
          );
        },
      });
      driveBodies.push({
        push: (text) => controller.enqueue(new TextEncoder().encode(text)),
        finish: () => controller.close(),
      });
      return new Response(stream, {
        headers: { "content-type": "text/plain" },
      });
    },
  );
});

afterEach(() => {
  replyFromOtherMailbox.enabled = false;
  vi.useRealTimers();
  cleanup();
});

async function openForm(
  layout?: "default" | "window",
  reopened?: { providerDraftMessageId: string },
) {
  const view = render(<Harness layout={layout} reopened={reopened} />);
  await waitFor(() =>
    expect(
      (screen.getByTestId("from-acc-2") as HTMLButtonElement).disabled,
    ).toBe(false),
  );
  return view;
}

async function attachDeviceFile(name: string) {
  const input = screen.getByTestId("compose-attachments-input");
  await act(async () => {
    fireEvent.change(input, {
      target: { files: [new File(["abc"], name, { type: "text/plain" })] },
    });
  });
}

const fileLines = () =>
  Array.from(screen.getByTestId("files").querySelectorAll("li")).map(
    (item) => item.textContent,
  );
const sender = () => screen.getByTestId("from").getAttribute("data-account");
const sendButton = () =>
  screen.getByRole("button", { name: "Send" }) as HTMLButtonElement;

async function changeTo(accountId: string) {
  await act(async () => {
    fireEvent.click(screen.getByTestId(`from-${accountId}`));
  });
  await waitFor(() => expect(sender()).toBe(accountId));
  await waitFor(() =>
    expect(
      (screen.getByTestId("from-acc-1") as HTMLButtonElement).disabled,
    ).toBe(false),
  );
}

describe("changing From and back", () => {
  it.each([
    ["without removing a file", false, false],
    ["with a file removed in between", true, false],
    ["with Outlook file ids that change", false, true],
    ["with a file removed and Outlook ids", true, true],
  ])("shows each file once, %s", async (_name, removeBetween, outlookIds) => {
    backend.outlookIds = outlookIds;
    await openForm();
    await attachDeviceFile("a.txt");
    await attachDeviceFile("b.txt");
    await waitFor(() =>
      expect(fileLines()).toEqual(["a.txt|uploaded", "b.txt|uploaded"]),
    );

    await changeTo("acc-2");
    await waitFor(() => expect(fileLines()).toHaveLength(2));
    const expected = removeBetween ? ["a.txt|uploaded"] : fileLines();
    if (removeBetween) {
      await act(async () => {
        fireEvent.click(screen.getByTestId("remove-b.txt"));
      });
      await waitFor(() => expect(fileLines()).toEqual(expected));
    }

    await changeTo("acc-1");
    await waitFor(() => expect(fileLines()).toEqual(expected));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(fileLines()).toEqual(expected);
  });

  it("keeps the Raven Drive mark of a file after the change", async () => {
    await openForm();
    await act(async () => {
      fireEvent.click(screen.getByTestId("attach-drive"));
    });
    await act(async () => {
      driveBodies[0].push("abc");
      driveBodies[0].finish();
    });
    await waitFor(() => expect(fileLines()).toEqual(["d.txt|uploaded"]));
    await changeTo("acc-2");
    await waitFor(() => expect(fileLines()).toEqual(["d.txt|uploaded"]));
    expect(screen.getByTestId("drive-marked").textContent).toBe("true");
  });
});

describe("one thing at a time", () => {
  it("does not let From change while a send waits for a download, and sends one letter", async () => {
    await openForm();
    await act(async () => {
      fireEvent.click(screen.getByTestId("attach-drive"));
    });
    await act(async () => {
      fireEvent.click(sendButton());
    });
    expect(
      (screen.getByTestId("from-acc-2") as HTMLButtonElement).disabled,
    ).toBe(true);
    await act(async () => {
      fireEvent.click(screen.getByTestId("from-acc-2"));
    });
    expect(mocks.moveDraft).not.toHaveBeenCalled();

    await act(async () => {
      driveBodies[0].push("abc");
      driveBodies[0].finish();
    });
    await waitFor(() =>
      expect(mocks.queueReaderEmail).toHaveBeenCalledTimes(1),
    );
    expect(mocks.moveDraft).not.toHaveBeenCalled();
    const draftId =
      mocks.queueReaderEmail.mock.calls[0][0].email.providerDraftId;
    expect(backend.drafts.has(draftId)).toBe(true);
  });

  it("does not send, discard, pop out or attach while the sender changes", async () => {
    let release!: () => void;
    moveGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    await openForm();
    await attachDeviceFile("a.txt");
    await waitFor(() => expect(fileLines()).toEqual(["a.txt|uploaded"]));

    await act(async () => {
      fireEvent.click(screen.getByTestId("from-acc-2"));
    });
    expect(sendButton().disabled).toBe(true);
    expect(
      (screen.getByTestId("send-later") as HTMLButtonElement).disabled,
    ).toBe(true);
    expect((screen.getByTestId("attach") as HTMLButtonElement).disabled).toBe(
      true,
    );
    // A submit that bypasses the disabled button does nothing.
    await act(async () => {
      fireEvent.submit(sendButton().closest("form") as HTMLFormElement);
    });
    // A file dropped while the move runs is not taken.
    await attachDeviceFile("late.txt");
    expect(fileLines()).toEqual(["a.txt|uploaded"]);
    // Nor is a file taken off while the move runs.
    await act(async () => {
      fireEvent.click(screen.getByTestId("remove-a.txt"));
    });
    expect(fileLines()).toEqual(["a.txt|uploaded"]);

    await act(async () => {
      release();
    });
    await waitFor(() => expect(sender()).toBe("acc-2"));
    await waitFor(() => expect(fileLines()).toEqual(["a.txt|uploaded"]));
    expect(mocks.queueReaderEmail).not.toHaveBeenCalled();
    expect(
      [...backend.drafts.values()].flat().map((file) => file.filename),
    ).toEqual(["a.txt"]);

    await act(async () => {
      fireEvent.click(sendButton());
    });
    await waitFor(() =>
      expect(mocks.queueReaderEmail).toHaveBeenCalledTimes(1),
    );
    expect(mocks.moveDraft).toHaveBeenCalledTimes(1);
    expect(
      mocks.queueReaderEmail.mock.calls[0][0].email.providerDraftId,
    ).toMatch(/^acc-2-draft/);
  });

  it("frees Send and From after a failed change", async () => {
    await openForm();
    await attachDeviceFile("a.txt");
    await waitFor(() => expect(fileLines()).toEqual(["a.txt|uploaded"]));
    mocks.moveDraft.mockRejectedValueOnce(new Error("down"));
    await act(async () => {
      fireEvent.click(screen.getByTestId("from-acc-2"));
    });
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalled());
    await waitFor(() => expect(sendButton().disabled).toBe(false));
    expect(
      (screen.getByTestId("from-acc-2") as HTMLButtonElement).disabled,
    ).toBe(false);
    expect(sender()).toBe("acc-1");
    await act(async () => {
      fireEvent.click(sendButton());
    });
    await waitFor(() =>
      expect(mocks.queueReaderEmail).toHaveBeenCalledTimes(1),
    );
  });
});

describe("a second submit", () => {
  it("returns the running one, so the form stays submitting until it ends", async () => {
    await openForm();
    await act(async () => {
      fireEvent.click(screen.getByTestId("attach-drive"));
    });
    const form = sendButton().closest("form") as HTMLFormElement;
    await act(async () => {
      fireEvent.submit(form);
    });
    await act(async () => {
      fireEvent.submit(form);
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(sendButton().querySelector("svg")).not.toBeNull();
    await act(async () => {
      driveBodies[0].push("abc");
      driveBodies[0].finish();
    });
    await waitFor(() =>
      expect(mocks.queueReaderEmail).toHaveBeenCalledTimes(1),
    );
    await waitFor(() => expect(sendButton().querySelector("svg")).toBeNull());
  });
});

describe("the chosen mailbox stays with the reply", () => {
  it("reopens, undoes and pops out with text, files and From", async () => {
    const first = await openForm();
    await attachDeviceFile("a.txt");
    await waitFor(() => expect(fileLines()).toEqual(["a.txt|uploaded"]));
    editor.html = "<p>Hello there</p>";
    await act(async () => {
      editor.props?.onStateChange({
        inlineContentIds: [],
        mode: "edited",
        preservedBlockIds: [],
      });
    });
    await changeTo("acc-2");
    await waitFor(() => expect(fileLines()).toEqual(["a.txt|uploaded"]));
    expect(getReplySender(SENDER_KEY)).toBe("acc-2");

    for (const layout of ["default", "window", "default"] as const) {
      first.unmount();
      const view = await openForm(layout);
      await waitFor(() => expect(sender()).toBe("acc-2"));
      await waitFor(() => expect(fileLines()).toEqual(["a.txt|uploaded"]));
      expect(screen.getByTestId("editor").textContent).toContain("Hello there");
      view.unmount();
    }
  });
});

describe("a reopened reply whose files cannot be listed", () => {
  const storedFile = {
    id: "old",
    filename: "old.txt",
    mimeType: "text/plain",
    size: 3,
    disposition: "attachment",
    draftAttachmentId: "old-att",
  };

  function storeReopened(attachments: unknown[], providerDraftId?: string) {
    backend.local.set("acc-1:t1:reply:m1", {
      emailAccountId: "acc-1",
      threadId: "t1",
      messageId: "reply:m1",
      revision: 1,
      updatedAt: 1,
      content: {
        ...(providerDraftId ? { providerDraftId } : {}),
        requestId: "req-2",
        values: { to: "them@example.test", subject: "Re: Hello" },
        draft: { editableHtml: "<p>kept text</p>", mode: "edited" },
        preservedBlocks: [],
        attachments,
        sendAt: "",
        remindAt: "",
      },
    });
    backend.listFails = true;
  }

  it.each([
    true,
    false,
  ])("sends with the stored list of files (online: %s)", async (online) => {
    storeReopened([storedFile], "draft-x");
    Object.defineProperty(window.navigator, "onLine", {
      configurable: true,
      value: online,
    });
    await openForm("default", { providerDraftMessageId: "dm-1" });
    await waitFor(() => expect(fileLines()).toEqual(["old.txt|uploaded"]));
    expect(screen.queryByText("Couldn't load the files")).toBeNull();
    expect(sendButton().disabled).toBe(false);
    await act(async () => {
      fireEvent.click(sendButton());
    });
    await waitFor(() =>
      expect(mocks.queueReaderEmail).toHaveBeenCalledTimes(1),
    );
  });

  it("holds Send when there is no stored list, and Try again finds a missing draft id", async () => {
    storeReopened([]);
    mocks.resolveDraftId.mockRejectedValueOnce(new Error("offline"));
    await openForm("default", { providerDraftMessageId: "dm-1" });
    await screen.findByText("Couldn't load the files");
    expect(sendButton().disabled).toBe(true);
    await act(async () => {
      fireEvent.submit(sendButton().closest("form") as HTMLFormElement);
    });
    expect(mocks.queueReaderEmail).not.toHaveBeenCalled();

    backend.listFails = false;
    backend.drafts.set("draft-found", [
      {
        id: "found-1",
        filename: "found.txt",
        mimeType: "text/plain",
        size: 3,
        disposition: "attachment",
      },
    ]);
    mocks.resolveDraftId.mockResolvedValue("draft-found");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    });
    await waitFor(() =>
      expect(screen.queryByText("Couldn't load the files")).toBeNull(),
    );
    expect(fileLines()).toEqual(["found.txt|uploaded"]);
    expect(sendButton().disabled).toBe(false);
  });
});

describe("files that cannot be listed after a change of From", () => {
  it("keeps the stored list and does not hold Send", async () => {
    await openForm();
    await attachDeviceFile("a.txt");
    await waitFor(() => expect(fileLines()).toEqual(["a.txt|uploaded"]));
    backend.listFails = true;
    await act(async () => {
      fireEvent.click(screen.getByTestId("from-acc-2"));
    });
    await waitFor(() => expect(sender()).toBe("acc-2"));
    await waitFor(() => expect(fileLines()).toEqual(["a.txt|uploaded"]));
    expect(screen.queryByText("Couldn't load the files")).toBeNull();
    expect(sendButton().disabled).toBe(false);
    await act(async () => {
      fireEvent.click(sendButton());
    });
    await waitFor(() =>
      expect(mocks.queueReaderEmail).toHaveBeenCalledTimes(1),
    );
  });
});

describe("Raven Drive downloads", () => {
  it("stops a download without a byte for 30 seconds and Send names the file", async () => {
    await openForm();
    vi.useFakeTimers();
    await act(async () => {
      fireEvent.click(screen.getByTestId("attach-drive"));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000);
      driveBodies[0].push("a");
      await vi.advanceTimersByTimeAsync(20_000);
    });
    expect(fileLines()).toEqual(["d.txt|uploading"]);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(11_000);
    });
    expect(fileLines()).toEqual(["d.txt|failed"]);
    await act(async () => {
      fireEvent.click(sendButton());
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(mocks.queueReaderEmail).not.toHaveBeenCalled();
    expect(
      String(mocks.toastError.mock.calls.at(-1)?.[0].description),
    ).toContain("d.txt");
  });
});

describe("a draft deleted elsewhere", () => {
  it("opens without its old id and old files", async () => {
    const key = "acc-1:reply:m1";
    backend.deleted.add("gone-draft");
    backend.local.set("acc-1:t1:reply:m1", {
      emailAccountId: "acc-1",
      threadId: "t1",
      messageId: "reply:m1",
      revision: 1,
      updatedAt: 1,
      content: {
        providerDraftId: "gone-draft",
        requestId: "req-1",
        values: { to: "them@example.test", subject: "Re: Hello" },
        draft: { editableHtml: "<p>kept text</p>", mode: "edited" },
        preservedBlocks: [],
        attachments: [
          {
            id: "old",
            filename: "old.txt",
            mimeType: "text/plain",
            size: 3,
            disposition: "attachment",
            draftAttachmentId: "old-att",
          },
        ],
        sendAt: "",
        remindAt: "",
      },
    });
    const session = getOrCreateComposeAttachmentSession("acc-1:req-1");
    session.providerDraftId = "gone-draft";
    registerSessionAttachments(session, [
      {
        id: "old",
        filename: "old.txt",
        mimeType: "text/plain",
        size: 3,
        disposition: "attachment",
        status: "uploaded",
        draftAttachmentId: "old-att",
      },
    ]);
    expect(key).toBeTruthy();

    await openForm();
    expect(fileLines()).toEqual([]);
    expect(getSessionProviderDraftId("acc-1:req-1")).toBeUndefined();
    expect(
      getComposeAttachmentSession("acc-1:req-1")?.attachments.size ?? 0,
    ).toBe(0);
  });
});
