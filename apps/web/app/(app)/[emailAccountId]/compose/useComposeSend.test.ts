// @vitest-environment jsdom
import type { MailClient } from "@inboxzero/mail-core/engine";
import { act, renderHook, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RavenDriveFileItem } from "@/app/api/user/raven-drive/files/route";
import {
  type ComposeAttachment,
  isDriveFileAttached,
} from "./compose-attachments";
import type { ComposeFormValues } from "./ComposeEmailForm";
import type { createInitialComposeContent } from "./initial-compose-content";
import { createTestActivity } from "./compose-activity.test-helper";
import { useComposeAttachments } from "./useComposeAttachments";
import type { useComposeDraft } from "./useComposeDraft";
import { useComposeSend } from "./useComposeSend";
import {
  clearAnsweredThreads,
  getAnsweredThreads,
  isAnsweredSince,
  noteThreadsRead,
} from "@/store/answered-threads";

const {
  toastErrorMock,
  toastSuccessMock,
  uploadDraftAttachmentMock,
  removeDraftAttachmentMock,
  forgetAttachedFilesMock,
  queueReaderEmailMock,
  resolveSendDraftIdMock,
} = vi.hoisted(() => ({
  toastErrorMock: vi.fn(),
  toastSuccessMock: vi.fn(),
  uploadDraftAttachmentMock: vi.fn(),
  removeDraftAttachmentMock: vi.fn(),
  forgetAttachedFilesMock: vi.fn(),
  queueReaderEmailMock: vi.fn(),
  resolveSendDraftIdMock: vi.fn(),
}));

vi.mock("@/components/Toast", () => ({
  toastError: toastErrorMock,
  toastSuccess: toastSuccessMock,
}));

vi.mock("@/providers/EmailAccountProvider", () => ({
  useAccount: () => ({ emailAccountId: "account-1" }),
}));

vi.mock("@/hooks/useDisplayedEmail", () => ({
  useDisplayedEmail: () => ({ showEmail: vi.fn() }),
}));

vi.mock("./upload-draft-attachment", () => ({
  uploadDraftAttachment: uploadDraftAttachmentMock,
  removeDraftAttachment: removeDraftAttachmentMock,
  forgetAttachedFiles: forgetAttachedFilesMock,
}));

vi.mock("./queued-reply", () => ({
  queueReaderEmail: queueReaderEmailMock,
  waitForReaderEmailSettlement: vi.fn(async () => ({
    status: "sent",
    messageId: "sent-msg-1",
    threadId: "thread-1",
  })),
  waitForQueuedSendToEnd: vi.fn(async () => ({ status: "queued" })),
  READER_EMAIL_SETTLEMENT_TIMEOUT_MS: 30_000,
}));

vi.mock("./send-draft-reference", () => ({
  resolveSendDraftId: resolveSendDraftIdMock,
}));

vi.mock("@/utils/email/outgoing-inline-images", () => ({
  publishOutgoingInlineImages: vi.fn(),
}));

vi.mock("@/hooks/useHiddenDraftMessageIds", () => ({
  hideSendingDraftMessages: vi.fn(() => () => {}),
  upcomingScheduledEmailsKey: (id: string) => ["upcoming-scheduled", id],
}));

vi.mock("@/utils/actions/scheduled-email", () => ({
  scheduleEmailAction: vi.fn(),
}));

vi.mock("./undo-send", () => ({
  beginUndoSend: vi.fn(),
  finishUndoSendToast: vi.fn(),
}));

const fetchMock = vi.fn();

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal("fetch", fetchMock);
  Object.defineProperty(window.navigator, "onLine", {
    configurable: true,
    value: true,
  });
  resolveSendDraftIdMock.mockResolvedValue({
    draftId: "draft-1",
    replacesUnconfirmedDraft: false,
  });
  queueReaderEmailMock.mockResolvedValue({
    status: "sent",
    messageId: "sent-msg-1",
    threadId: "thread-1",
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function driveItem(id: string, name: string, size = 1024): RavenDriveFileItem {
  return { id, name, kind: "file", size };
}

function createComposeSendHarness(mailboxId = "account-1") {
  let attachments: ComposeAttachment[] = [];
  const attachmentsRef = { current: attachments };
  const uploadedByDraftId = new Map<
    string,
    {
      id: string;
      filename: string;
      mimeType: string;
      size: number;
      disposition: "attachment" | "inline";
      messageId: string;
      providerAttachmentId: string;
    }
  >();
  let nextUploadSeq = 1;

  uploadDraftAttachmentMock.mockImplementation(
    async ({
      attachment,
    }: {
      attachment: {
        id: string;
        filename: string;
        mimeType: string;
        size: number;
        disposition: "attachment" | "inline";
      };
    }) => {
      const attachmentId = `draft-att-${nextUploadSeq++}`;
      uploadedByDraftId.set(attachmentId, {
        id: attachmentId,
        filename: attachment.filename,
        mimeType: attachment.mimeType,
        size: attachment.size,
        disposition: attachment.disposition,
        messageId: "msg-1",
        providerAttachmentId: attachmentId,
      });
      return {
        attachmentId,
        messageId: "msg-1",
        attachments: Array.from(uploadedByDraftId.values()),
      };
    },
  );

  removeDraftAttachmentMock.mockImplementation(
    async ({ attachmentId }: { attachmentId: string }) => {
      uploadedByDraftId.delete(attachmentId);
      return {
        messageId: "msg-1",
        attachments: Array.from(uploadedByDraftId.values()),
      };
    },
  );

  const draftQueueKey = `send-test-queue-${Math.random()}`;
  const draft = {
    requestId: `req-${Math.random()}`,
    deliveryPath: { current: undefined },
    providerDraftId: { current: "draft-1" },
    draftQueueKey,
    attachmentsRef,
    updateAttachments: vi.fn((next: ComposeAttachment[]) => {
      attachments = next;
      attachmentsRef.current = next;
    }),
    captureDraft: vi.fn(),
    flushDraft: vi.fn(async () => true),
    clearLocalDraft: vi.fn(async () => undefined),
    stopProviderAutosave: vi.fn(async () => undefined),
    resumeProviderAutosave: vi.fn(),
    ensureProviderDraft: vi.fn(async () => "draft-1"),
    followDraftMessage: vi.fn(async () => undefined),
    forgetAttachedComposeFiles: vi.fn(),
    activity: createTestActivity(),
    initialDraftMissing: false,
    isDiscarding: false,
  } as unknown as ReturnType<typeof useComposeDraft>;

  const initialComposer = {
    draft: {
      editableHtml: "<p>Here are the files.</p>",
      mode: "edited" as const,
      quotedHtml: "",
      signatureHtml: "",
    },
    preservedBlocks: [],
    attachments: [],
  } as unknown as ReturnType<typeof createInitialComposeContent>;

  const formValues: ComposeFormValues = {
    to: "ada@example.com",
    subject: "Files from Raven Drive",
  };

  const rendered = renderHook(() => {
    const [isSubmitting, setIsSubmitting] = useState(false);
    const composeAttachments = useComposeAttachments({
      draft,
      emailAccountId: "account-1",
      editorRef: { current: null },
      isSubmitting,
    });
    const composeSend = useComposeSend({
      draft,
      initialComposer,
      emailAccountId: mailboxId,
      client: {} as MailClient,
      editorRef: { current: null },
      formRef: { current: null },
      sendAndMarkDoneButtonRef: { current: null },
      pendingRecipientsRef: { current: { to: "", cc: "", bcc: "" } },
      forwardedAttachmentCount: 0,
      filesUnavailable: false,
      sendAt: "",
      remindAt: "",
      setSubmissionError: vi.fn(),
      isInlineReply: false,
      canScheduleDelivery: true,
      onDeliveryStart: composeAttachments.cancelDriveDownloads,
    });
    // Mirrors react-hook-form handleSubmit setting isSubmitting while onSubmit runs.
    const submit = async () => {
      setIsSubmitting(true);
      try {
        await composeSend.onSubmit(formValues);
      } finally {
        setIsSubmitting(false);
      }
    };
    return {
      ...composeAttachments,
      ...composeSend,
      isSubmitting,
      submit,
      rawOnSubmit: () => composeSend.onSubmit(formValues),
    };
  });

  return {
    ...rendered,
    draft,
    getAttachments: () => attachments,
  };
}

describe("useComposeSend with Raven Drive downloads", () => {
  it("waits when Send is pressed while file 2 of 3 is downloading, then sends once with all three", async () => {
    const deferredDownloads = new Map<
      string,
      { resolve: (response: Response) => void }
    >();
    fetchMock.mockImplementation((url: string) => {
      const id = url.split("/").pop()!;
      return new Promise<Response>((resolve) => {
        deferredDownloads.set(id, { resolve });
      });
    });

    const { result, getAttachments } = createComposeSendHarness();

    let attachPromise!: Promise<void>;
    act(() => {
      attachPromise = result.current.attachRavenDriveFiles([
        driveItem("f-1", "One.pdf", 100),
        driveItem("f-2", "Two.pdf", 200),
        driveItem("f-3", "Three.pdf", 300),
      ]);
    });

    // File 1 finishes downloading and starts uploading while file 2 is still downloading.
    await act(async () => {
      deferredDownloads.get("f-1")?.resolve(
        new Response("one", {
          status: 200,
          headers: { "Content-Type": "application/pdf" },
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    // Press Send while file 2 (and queued file 3) are still downloading.
    let sendPromise!: Promise<void>;
    act(() => {
      sendPromise = result.current.submit();
    });

    // Send must wait rather than sending or refusing immediately.
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(queueReaderEmailMock).not.toHaveBeenCalled();

    // Finish file 2 and file 3 while Send is waiting (isSubmitting is true).
    await act(async () => {
      deferredDownloads.get("f-2")?.resolve(
        new Response("two", {
          status: 200,
          headers: { "Content-Type": "application/pdf" },
        }),
      );
    });
    await waitFor(() => expect(deferredDownloads.has("f-3")).toBe(true));
    await act(async () => {
      deferredDownloads.get("f-3")?.resolve(
        new Response("three", {
          status: 200,
          headers: { "Content-Type": "application/pdf" },
        }),
      );
      await Promise.all([attachPromise, sendPromise]);
    });

    expect(toastErrorMock).not.toHaveBeenCalled();
    expect(queueReaderEmailMock).toHaveBeenCalledTimes(1);
    const queuedCall = queueReaderEmailMock.mock.calls[0]?.[0];
    expect(
      queuedCall.attachments.map((a: { filename: string }) => a.filename),
    ).toEqual(["One.pdf", "Two.pdf", "Three.pdf"]);
    expect(getAttachments().every((a) => a.status === "uploaded")).toBe(true);
  });

  it("refuses to send and names file 2 when file 2 fails while Send waits, then lets the user remove it and send", async () => {
    const deferredDownloads = new Map<
      string,
      { resolve: (response: Response) => void }
    >();
    fetchMock.mockImplementation((url: string) => {
      const id = url.split("/").pop()!;
      return new Promise<Response>((resolve) => {
        deferredDownloads.set(id, { resolve });
      });
    });

    const { result, getAttachments } = createComposeSendHarness();

    let attachPromise!: Promise<void>;
    act(() => {
      attachPromise = result.current.attachRavenDriveFiles([
        driveItem("f-1", "One.pdf", 100),
        driveItem("f-2", "Two.pdf", 200),
        driveItem("f-3", "Three.pdf", 300),
      ]);
    });

    // File 1 finishes downloading first.
    await act(async () => {
      deferredDownloads.get("f-1")?.resolve(
        new Response("one", {
          status: 200,
          headers: { "Content-Type": "application/pdf" },
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    // Press Send while file 2 is downloading.
    let sendPromise!: Promise<void>;
    act(() => {
      sendPromise = result.current.submit();
    });

    // File 2 fails with 404; file 3 succeeds.
    await act(async () => {
      deferredDownloads
        .get("f-2")
        ?.resolve(Response.json({ error: "Not found." }, { status: 404 }));
    });
    await waitFor(() => expect(deferredDownloads.has("f-3")).toBe(true));
    await act(async () => {
      deferredDownloads.get("f-3")?.resolve(
        new Response("three", {
          status: 200,
          headers: { "Content-Type": "application/pdf" },
        }),
      );
      await Promise.all([attachPromise, sendPromise]);
    });

    // Email must NOT have been sent without file 2.
    expect(queueReaderEmailMock).not.toHaveBeenCalled();

    // File 2 is named and marked failed with its reason (never left stuck at uploading).
    const failedFile = getAttachments().find((a) => a.filename === "Two.pdf");
    expect(failedFile).toMatchObject({
      filename: "Two.pdf",
      status: "failed",
      error:
        "Two.pdf wasn't attached because the file is no longer in Raven Drive.",
    });
    expect(failedFile?.progress).toBeUndefined();
    expect(
      isDriveFileAttached(getAttachments(), {
        id: "f-2",
        name: "Two.pdf",
        size: 200,
      }),
    ).toBe(false);
    expect(toastErrorMock).toHaveBeenCalledWith({
      description:
        "Two.pdf wasn't attached because the file is no longer in Raven Drive.",
    });
    expect(toastErrorMock).toHaveBeenCalledWith({
      description:
        "Two.pdf isn't attached. Remove it or attach it again before sending.",
    });

    // Person removes the failed file and presses Send -> email sends with files 1 and 3.
    act(() => {
      result.current.removeAttachment(failedFile!);
    });

    await act(async () => {
      await result.current.submit();
    });

    expect(queueReaderEmailMock).toHaveBeenCalledTimes(1);
    const queuedCall = queueReaderEmailMock.mock.calls[0]?.[0];
    expect(
      queuedCall.attachments.map((a: { filename: string }) => a.filename),
    ).toEqual(["One.pdf", "Three.pdf"]);
  });

  it("sends only once when Send is double-clicked while a Raven Drive file is downloading", async () => {
    const deferredDownloads = new Map<
      string,
      { resolve: (response: Response) => void }
    >();
    fetchMock.mockImplementation((url: string) => {
      const id = url.split("/").pop()!;
      return new Promise<Response>((resolve) => {
        deferredDownloads.set(id, { resolve });
      });
    });

    const { result } = createComposeSendHarness();

    let attachPromise!: Promise<void>;
    act(() => {
      attachPromise = result.current.attachRavenDriveFiles([
        driveItem("f-1", "One.pdf", 100),
        driveItem("f-2", "Two.pdf", 200),
        driveItem("f-3", "Three.pdf", 300),
      ]);
    });

    // Trigger Send twice back-to-back before React disables the button.
    let firstSend: Promise<void> | undefined;
    let secondSend: Promise<void> | undefined;
    act(() => {
      firstSend = result.current.rawOnSubmit();
      secondSend = result.current.rawOnSubmit();
    });

    await act(async () => {
      deferredDownloads.get("f-1")?.resolve(
        new Response("one", {
          status: 200,
          headers: { "Content-Type": "application/pdf" },
        }),
      );
      deferredDownloads.get("f-2")?.resolve(
        new Response("two", {
          status: 200,
          headers: { "Content-Type": "application/pdf" },
        }),
      );
    });
    await waitFor(() => expect(deferredDownloads.has("f-3")).toBe(true));
    await act(async () => {
      deferredDownloads.get("f-3")?.resolve(
        new Response("three", {
          status: 200,
          headers: { "Content-Type": "application/pdf" },
        }),
      );
      await Promise.all([attachPromise, firstSend, secondSend]);
    });

    expect(queueReaderEmailMock).toHaveBeenCalledTimes(1);
    const queuedCall = queueReaderEmailMock.mock.calls[0]?.[0];
    expect(
      queuedCall.attachments.map((a: { filename: string }) => a.filename),
    ).toEqual(["One.pdf", "Two.pdf", "Three.pdf"]);
  });
});

describe("useComposeSend marks the answered thread", () => {
  it("in the mailbox the answer goes through, not the one the page shows", async () => {
    clearAnsweredThreads();
    const incomingAt = 1_766_700_000_000;
    noteThreadsRead({}, [
      { key: "account-2:thread-1", newestIncomingAt: incomingAt },
      { key: "account-1:thread-1", newestIncomingAt: incomingAt },
    ]);
    const { result } = createComposeSendHarness("account-2");

    await act(async () => {
      await result.current.rawOnSubmit();
    });

    expect(queueReaderEmailMock).toHaveBeenCalledTimes(1);
    const answered = getAnsweredThreads();
    expect(isAnsweredSince(answered, "account-2:thread-1", incomingAt)).toBe(
      true,
    );
    expect(isAnsweredSince(answered, "account-1:thread-1", incomingAt)).toBe(
      false,
    );
  });
});
