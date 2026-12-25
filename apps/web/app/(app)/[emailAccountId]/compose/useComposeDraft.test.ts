// @vitest-environment jsdom
import type { EmailEditorHandle } from "@inboxzero/email-editor/web";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { useForm } from "react-hook-form";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RavenDriveFileItem } from "@/app/api/user/raven-drive/files/route";
import {
  clearLocalReplyDrafts,
  getReplyDraft,
  type ReplyDraftIdentity,
  type StoredReplyDraft,
} from "@/utils/mail-engine/reply-drafts";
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
  localDraftIdentity = {
    emailAccountId: "account-1",
    threadId: `thread-${Math.random()}`,
    messageId: `msg-${Math.random()}:reply`,
  },
  storedDraft,
}: {
  providerDraftId?: string;
  providerDraftMessageId?: string;
  localDraftIdentity?: ReplyDraftIdentity;
  storedDraft?: StoredReplyDraft;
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

  const editorRef: { current: EmailEditorHandle | null } = {
    current: {
      getValue: () => ({
        editableHtml: "<p>Hello</p>",
        mode: "edited",
        inlineContentIds: [],
        preservedBlockIds: [],
      }),
    } as unknown as EmailEditorHandle,
  };

  const rendered = renderHook(() => {
    const { getValues, watch } = useForm<ComposeFormValues>({
      defaultValues: { to: "ada@example.com", subject: "Hello" },
    });
    const draft = useComposeDraft({
      emailAccountId: "account-1",
      accountProvider: "google",
      client: null,
      storedDraft,
      localDraftIdentity,
      providerDraftMessageId,
      initialProviderDraftId: providerDraftId,
      initialDraftMissing: false,
      draftMode: "reply",
      initialComposer,
      editorRef,
      getValues,
      watch,
      pendingRecipientsRef: { current: { to: "", cc: "", bcc: "" } },
      sendAt: "",
      remindAt: "",
    });
    const attachments = useComposeAttachments({
      draft,
      emailAccountId: "account-1",
      editorRef,
      isSubmitting: false,
    });
    return { draft, attachments };
  });

  return {
    ...rendered,
    localDraftIdentity,
    unmountComposer: () => {
      rendered.unmount();
      editorRef.current = null;
    },
  };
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

describe("useComposeDraft pop out and closing window during Raven Drive downloads", () => {
  it("keeps downloading across pop out, shows live files in the popped-out window, and lets the user cancel or finish them there", async () => {
    const pending = new Map<
      string,
      { signal?: AbortSignal; resolve: (response: Response) => void }
    >();
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      const id = url.split("/").pop()!;
      return new Promise<Response>((resolve, reject) => {
        pending.set(id, { signal: init?.signal ?? undefined, resolve });
        init?.signal?.addEventListener("abort", () => {
          reject(new DOMException("Aborted", "AbortError"));
        });
      });
    });

    const uploadedById = new Map<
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
    let seq = 1;
    uploadDraftAttachmentMock.mockImplementation(async ({ attachment }) => {
      const id = `att-${seq++}`;
      uploadedById.set(id, {
        id,
        filename: attachment.filename,
        mimeType: attachment.mimeType,
        size: attachment.size,
        disposition: attachment.disposition,
        messageId: "msg-1",
        providerAttachmentId: id,
      });
      return {
        attachmentId: id,
        messageId: "msg-1",
        attachments: Array.from(uploadedById.values()),
      };
    });

    const inlineComposer = renderComposeDraftAndAttachments();
    let attachPromise!: Promise<void>;
    act(() => {
      attachPromise =
        inlineComposer.result.current.attachments.attachRavenDriveFiles([
          driveItem("f-a", "Alpha.pdf", 1024),
          driveItem("f-b", "Beta.pdf", 2048),
        ]);
    });

    // Pop out: flush draft and unmount inline composer while both files download.
    await act(async () => {
      expect(await inlineComposer.result.current.draft.flushDraft()).toBe(true);
    });
    inlineComposer.unmountComposer();

    // Neither download was aborted when popping out.
    expect(pending.get("f-a")?.signal?.aborted).toBe(false);
    expect(pending.get("f-b")?.signal?.aborted).toBe(false);

    // Popped-out window mounts from the stored local draft with the same session.
    const storedDraft = await getReplyDraft(inlineComposer.localDraftIdentity);
    expect(storedDraft?.content?.requestId).toBeTruthy();

    const poppedOut = renderComposeDraftAndAttachments({
      localDraftIdentity: inlineComposer.localDraftIdentity,
      storedDraft,
    });

    // Popped-out window immediately lists both downloading files.
    expect(
      poppedOut.result.current.draft.attachments.map((a) => ({
        filename: a.filename,
        status: a.status,
        ravenDriveFileId: a.ravenDriveFileId,
      })),
    ).toEqual([
      { filename: "Alpha.pdf", status: "uploading", ravenDriveFileId: "f-a" },
      { filename: "Beta.pdf", status: "uploading", ravenDriveFileId: "f-b" },
    ]);

    // Cancelling Beta from the popped-out window aborts its download, while Alpha finishes.
    const beta = poppedOut.result.current.draft.attachments.find(
      (a) => a.filename === "Beta.pdf",
    )!;
    act(() => {
      poppedOut.result.current.attachments.removeAttachment(beta);
    });
    expect(pending.get("f-b")?.signal?.aborted).toBe(true);
    expect(pending.get("f-a")?.signal?.aborted).toBe(false);

    await act(async () => {
      pending.get("f-a")?.resolve(
        new Response("alpha bytes", {
          status: 200,
          headers: { "Content-Type": "application/pdf" },
        }),
      );
      await attachPromise;
    });

    expect(poppedOut.result.current.draft.attachments).toEqual([
      expect.objectContaining({
        filename: "Alpha.pdf",
        status: "uploaded",
        ravenDriveFileId: "f-a",
      }),
    ]);
    expect(toastErrorMock).not.toHaveBeenCalled();
  });

  it("lists a file that failed during pop-out handoff as not attached in the popped-out window while keeping uploaded ones", async () => {
    const pending = new Map<
      string,
      { resolve: (response: Response) => void }
    >();
    fetchMock.mockImplementation((url: string) => {
      const id = url.split("/").pop()!;
      return new Promise<Response>((resolve) => {
        pending.set(id, { resolve });
      });
    });

    const inlineComposer = renderComposeDraftAndAttachments();
    let attachPromise!: Promise<void>;
    act(() => {
      attachPromise =
        inlineComposer.result.current.attachments.attachRavenDriveFiles([
          driveItem("f-good", "Good.pdf", 1024),
          driveItem("f-bad", "Broken.pdf", 2048),
        ]);
    });

    await act(async () => {
      await inlineComposer.result.current.draft.flushDraft();
    });
    inlineComposer.unmountComposer();

    // Both settle in the gap before the popped-out window finishes mounting.
    await act(async () => {
      pending.get("f-good")?.resolve(
        new Response("good bytes", {
          status: 200,
          headers: { "Content-Type": "application/pdf" },
        }),
      );
      pending
        .get("f-bad")
        ?.resolve(Response.json({ error: "Not found." }, { status: 404 }));
      await attachPromise;
    });

    const storedDraft = await getReplyDraft(inlineComposer.localDraftIdentity);
    const poppedOut = renderComposeDraftAndAttachments({
      localDraftIdentity: inlineComposer.localDraftIdentity,
      storedDraft,
    });

    expect(
      poppedOut.result.current.draft.attachments.map((a) => ({
        filename: a.filename,
        status: a.status,
        error: a.error,
      })),
    ).toEqual([
      { filename: "Good.pdf", status: "uploaded", error: undefined },
      {
        filename: "Broken.pdf",
        status: "failed",
        error:
          "Broken.pdf wasn't attached because the file is no longer in Raven Drive.",
      },
    ]);
    expect(toastErrorMock).toHaveBeenCalledWith({
      description:
        "Broken.pdf wasn't attached because the file is no longer in Raven Drive.",
    });
  });

  it("keeps uploading to the mailbox draft and local draft when the compose window closes without discarding", async () => {
    let resolveFetch!: (response: Response) => void;
    let capturedSignal: AbortSignal | undefined;
    fetchMock.mockImplementation((_url: string, init?: RequestInit) => {
      capturedSignal = init?.signal ?? undefined;
      return new Promise<Response>((resolve) => {
        resolveFetch = resolve;
      });
    });

    const composer = renderComposeDraftAndAttachments();
    let attachPromise!: Promise<void>;
    act(() => {
      attachPromise = composer.result.current.attachments.attachRavenDriveFiles(
        [driveItem("f-closed", "ClosedWindow.pdf", 512)],
      );
    });

    composer.unmountComposer();
    expect(capturedSignal?.aborted).toBe(false);

    await act(async () => {
      resolveFetch(
        new Response("closed window bytes", {
          status: 200,
          headers: { "Content-Type": "application/pdf" },
        }),
      );
      await attachPromise;
    });

    expect(uploadDraftAttachmentMock).toHaveBeenCalledTimes(1);
    await waitFor(async () => {
      const saved = await getReplyDraft(composer.localDraftIdentity);
      expect(saved?.content?.attachments).toEqual([
        expect.objectContaining({ filename: "ClosedWindow.pdf" }),
      ]);
    });
  });

  it("aborts open Raven Drive downloads when the browser window closes for good (pagehide)", async () => {
    let capturedSignal: AbortSignal | undefined;
    let resolveFetch!: (response: Response) => void;
    fetchMock.mockImplementation((_url: string, init?: RequestInit) => {
      capturedSignal = init?.signal ?? undefined;
      return new Promise<Response>((resolve) => {
        resolveFetch = resolve;
      });
    });

    const composer = renderComposeDraftAndAttachments();
    let attachPromise!: Promise<void>;
    act(() => {
      attachPromise = composer.result.current.attachments.attachRavenDriveFiles(
        [driveItem("f-pagehide", "TabClosed.pdf", 512)],
      );
    });

    window.dispatchEvent(new Event("pagehide"));
    expect(capturedSignal?.aborted).toBe(true);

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
});
