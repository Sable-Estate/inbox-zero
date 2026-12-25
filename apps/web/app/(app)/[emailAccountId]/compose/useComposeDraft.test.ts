// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { useForm } from "react-hook-form";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RavenDriveFileItem } from "@/app/api/user/raven-drive/files/route";
import { clearLocalReplyDrafts } from "@/utils/mail-engine/reply-drafts";
import type { ComposeFormValues } from "./ComposeEmailForm";
import type { createInitialComposeContent } from "./initial-compose-content";
import { useComposeAttachments } from "./useComposeAttachments";
import { useComposeDraft } from "./useComposeDraft";

const {
  toastErrorMock,
  discardMailboxDraftMock,
  saveComposeDraftActionMock,
  updateDraftActionMock,
  uploadDraftAttachmentMock,
  removeDraftAttachmentMock,
  forgetAttachedFilesMock,
  resolveDraftIdMock,
} = vi.hoisted(() => ({
  toastErrorMock: vi.fn(),
  discardMailboxDraftMock: vi.fn(),
  saveComposeDraftActionMock: vi.fn(),
  updateDraftActionMock: vi.fn(),
  uploadDraftAttachmentMock: vi.fn(),
  removeDraftAttachmentMock: vi.fn(),
  forgetAttachedFilesMock: vi.fn(),
  resolveDraftIdMock: vi.fn(),
}));

vi.mock("@/components/Toast", () => ({
  toastError: toastErrorMock,
}));

vi.mock("@/utils/mail-engine/discard-mailbox-draft", () => ({
  discardMailboxDraft: discardMailboxDraftMock,
}));

vi.mock("@/utils/actions/mail", () => ({
  saveComposeDraftAction: saveComposeDraftActionMock,
  updateDraftAction: updateDraftActionMock,
}));

vi.mock("./upload-draft-attachment", () => ({
  uploadDraftAttachment: uploadDraftAttachmentMock,
  removeDraftAttachment: removeDraftAttachmentMock,
  forgetAttachedFiles: forgetAttachedFilesMock,
  resolveDraftId: resolveDraftIdMock,
}));

const fetchMock = vi.fn();

beforeEach(() => {
  vi.resetAllMocks();
  clearLocalReplyDrafts();
  vi.stubGlobal("fetch", fetchMock);
  let nextSeq = 1;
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
      const attachmentId = `draft-att-${nextSeq++}`;
      return {
        attachmentId,
        messageId: "msg-1",
        attachments: [
          {
            id: attachmentId,
            filename: attachment.filename,
            mimeType: attachment.mimeType,
            size: attachment.size,
            disposition: attachment.disposition,
            messageId: "msg-1",
            providerAttachmentId: attachmentId,
          },
        ],
      };
    },
  );
});

afterEach(() => {
  cleanup();
  clearLocalReplyDrafts();
  vi.unstubAllGlobals();
});

function driveItem(id: string, name: string, size = 1024): RavenDriveFileItem {
  return { id, name, kind: "file", size };
}

function renderComposeDraftAndAttachments({
  providerDraftId = "draft-1",
  providerDraftMessageId,
}: {
  providerDraftId?: string;
  providerDraftMessageId?: string;
} = {}) {
  const initialComposer = {
    draft: {
      editableHtml: "<p>Hello</p>",
      mode: "edited" as const,
      quotedHtml: "",
      signatureHtml: "",
    },
    preservedBlocks: [],
    attachments: [],
  } as unknown as ReturnType<typeof createInitialComposeContent>;

  const localDraftIdentity = {
    emailAccountId: "account-1",
    threadId: `thread-${Math.random()}`,
    messageId: `msg-${Math.random()}:reply`,
  };

  return renderHook(() => {
    const { getValues, watch } = useForm<ComposeFormValues>({
      defaultValues: { to: "ada@example.com", subject: "Hello" },
    });
    const draft = useComposeDraft({
      emailAccountId: "account-1",
      accountProvider: "google",
      client: null,
      localDraftIdentity,
      providerDraftMessageId,
      initialProviderDraftId: providerDraftId,
      initialDraftMissing: false,
      draftMode: "reply",
      initialComposer,
      editorRef: { current: null },
      getValues,
      watch,
      pendingRecipientsRef: { current: { to: "", cc: "", bcc: "" } },
      sendAt: "",
      remindAt: "",
    });
    const attachments = useComposeAttachments({
      draft,
      emailAccountId: "account-1",
      editorRef: { current: null },
      isSubmitting: false,
    });
    return { draft, attachments };
  });
}

describe("useComposeDraft discard with Raven Drive downloads", () => {
  it("keeps downloading and attaches the file when mailbox discard fails", async () => {
    let capturedSignal: AbortSignal | undefined;
    let resolveFetch!: (response: Response) => void;
    fetchMock.mockImplementation((_url: string, init?: RequestInit) => {
      capturedSignal = init?.signal ?? undefined;
      return new Promise<Response>((resolve, reject) => {
        resolveFetch = resolve;
        init?.signal?.addEventListener("abort", () => {
          reject(new DOMException("Aborted", "AbortError"));
        });
      });
    });
    discardMailboxDraftMock.mockRejectedValueOnce(new Error("Offline"));

    const { result } = renderComposeDraftAndAttachments();

    let attachPromise!: Promise<void>;
    act(() => {
      attachPromise = result.current.attachments.attachRavenDriveFiles([
        driveItem("f-1", "Report.pdf", 2048),
      ]);
    });

    const onDiscard = vi.fn(() => true);
    await act(async () => {
      await result.current.draft.discard(onDiscard);
    });

    expect(toastErrorMock).toHaveBeenCalledWith({ description: "Offline" });
    expect(onDiscard).not.toHaveBeenCalled();
    expect(capturedSignal?.aborted).toBe(false);
    expect(result.current.draft.attachments).toEqual([
      expect.objectContaining({
        filename: "Report.pdf",
        status: "uploading",
        ravenDriveFileId: "f-1",
      }),
    ]);

    await act(async () => {
      resolveFetch(
        new Response("report bytes", {
          status: 200,
          headers: { "Content-Type": "application/pdf" },
        }),
      );
      await attachPromise;
    });

    expect(uploadDraftAttachmentMock).toHaveBeenCalledTimes(1);
    expect(result.current.draft.attachments).toEqual([
      expect.objectContaining({
        filename: "Report.pdf",
        status: "uploaded",
        ravenDriveFileId: "f-1",
      }),
    ]);
  });

  it("lets a file that finishes downloading mid-discard upload once a called-off discard returns false", async () => {
    let capturedSignal: AbortSignal | undefined;
    let resolveFetch!: (response: Response) => void;
    fetchMock.mockImplementation((_url: string, init?: RequestInit) => {
      capturedSignal = init?.signal ?? undefined;
      return new Promise<Response>((resolve, reject) => {
        resolveFetch = resolve;
        init?.signal?.addEventListener("abort", () => {
          reject(new DOMException("Aborted", "AbortError"));
        });
      });
    });

    const { result } = renderComposeDraftAndAttachments({
      providerDraftMessageId: "mailbox-draft-msg-1",
    });

    let attachPromise!: Promise<void>;
    act(() => {
      attachPromise = result.current.attachments.attachRavenDriveFiles([
        driveItem("f-2", "Specs.pdf", 1024),
      ]);
    });

    let resolveOnDiscard!: (discarded: boolean) => void;
    const onDiscard = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolveOnDiscard = resolve;
        }),
    );

    let discardPromise!: Promise<void>;
    act(() => {
      discardPromise = result.current.draft.discard(onDiscard);
    });

    expect(capturedSignal?.aborted).toBe(false);

    // Download completes while discard is still awaiting confirmation.
    await act(async () => {
      resolveFetch(
        new Response("specs bytes", {
          status: 200,
          headers: { "Content-Type": "application/pdf" },
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    // Discard fails and returns false -> upload runs and attaches the file.
    await act(async () => {
      resolveOnDiscard(false);
      await Promise.all([discardPromise, attachPromise]);
    });

    expect(capturedSignal?.aborted).toBe(false);
    expect(uploadDraftAttachmentMock).toHaveBeenCalledTimes(1);
    expect(result.current.draft.attachments).toEqual([
      expect.objectContaining({
        filename: "Specs.pdf",
        status: "uploaded",
        ravenDriveFileId: "f-2",
      }),
    ]);
  });

  it("cancels open Raven Drive downloads once discard succeeds and never uploads afterwards", async () => {
    let capturedSignal: AbortSignal | undefined;
    let resolveFetch!: (response: Response) => void;
    fetchMock.mockImplementation((_url: string, init?: RequestInit) => {
      capturedSignal = init?.signal ?? undefined;
      return new Promise<Response>((resolve) => {
        resolveFetch = resolve;
      });
    });
    discardMailboxDraftMock.mockResolvedValueOnce(undefined);

    const { result } = renderComposeDraftAndAttachments();

    let attachPromise!: Promise<void>;
    act(() => {
      attachPromise = result.current.attachments.attachRavenDriveFiles([
        driveItem("f-3", "DraftFile.pdf", 2048),
      ]);
    });

    const onDiscard = vi.fn(() => true);
    await act(async () => {
      await result.current.draft.discard(onDiscard);
    });

    expect(onDiscard).toHaveBeenCalledTimes(1);
    expect(capturedSignal?.aborted).toBe(true);

    // Even if fetch settles after discard succeeded, nothing uploads.
    await act(async () => {
      resolveFetch(
        new Response("late bytes", {
          status: 200,
          headers: { "Content-Type": "application/pdf" },
        }),
      );
      await attachPromise;
    });

    expect(uploadDraftAttachmentMock).not.toHaveBeenCalled();
    expect(toastErrorMock).not.toHaveBeenCalled();
  });

  it("never uploads a download that finishes while a succeeding discard is in flight", async () => {
    let resolveFetch!: (response: Response) => void;
    fetchMock.mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        }),
    );

    let resolveDiscardMailbox!: () => void;
    discardMailboxDraftMock.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveDiscardMailbox = resolve;
        }),
    );

    const { result } = renderComposeDraftAndAttachments();

    let attachPromise!: Promise<void>;
    act(() => {
      attachPromise = result.current.attachments.attachRavenDriveFiles([
        driveItem("f-4", "RaceFile.pdf", 1024),
      ]);
    });

    let discardPromise!: Promise<void>;
    act(() => {
      discardPromise = result.current.draft.discard(() => true);
    });

    // Download completes while discardMailboxDraft is in flight.
    await act(async () => {
      resolveFetch(
        new Response("race bytes", {
          status: 200,
          headers: { "Content-Type": "application/pdf" },
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    // Discard succeeds -> queued upload must not run.
    await act(async () => {
      resolveDiscardMailbox();
      await Promise.all([discardPromise, attachPromise]);
    });

    expect(uploadDraftAttachmentMock).not.toHaveBeenCalled();
    expect(toastErrorMock).not.toHaveBeenCalled();
  });
});
