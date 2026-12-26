// @vitest-environment jsdom
import { EMAIL_ATTACHMENT_LIMITS } from "@inboxzero/email-editor/core";
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RavenDriveFileItem } from "@/app/api/user/raven-drive/files/route";
import {
  type ComposeAttachment,
  mergeDraftAttachments,
  toAttachmentReference,
} from "./compose-attachments";
import { createTestActivity } from "./compose-activity.test-helper";
import { useComposeAttachments } from "./useComposeAttachments";
import type { useComposeDraft } from "./useComposeDraft";

const {
  toastErrorMock,
  uploadDraftAttachmentMock,
  removeDraftAttachmentMock,
  forgetAttachedFilesMock,
} = vi.hoisted(() => ({
  toastErrorMock: vi.fn(),
  uploadDraftAttachmentMock: vi.fn(),
  removeDraftAttachmentMock: vi.fn(),
  forgetAttachedFilesMock: vi.fn(),
}));

vi.mock("@/components/Toast", () => ({
  toastError: toastErrorMock,
}));

vi.mock("./upload-draft-attachment", () => ({
  uploadDraftAttachment: uploadDraftAttachmentMock,
  removeDraftAttachment: removeDraftAttachmentMock,
  forgetAttachedFiles: forgetAttachedFilesMock,
}));

const fetchMock = vi.fn();

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function createDraftHarness(initialUploaded: ComposeAttachment[] = []) {
  let attachments: ComposeAttachment[] = [...initialUploaded];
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
  for (const item of initialUploaded) {
    const id = item.draftAttachmentId ?? item.id;
    uploadedByDraftId.set(id, {
      id,
      filename: item.filename,
      mimeType: item.mimeType,
      size: item.size,
      disposition: item.disposition,
      messageId: "msg-1",
      providerAttachmentId: id,
    });
  }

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

  const draft = {
    attachmentsRef,
    draftQueueKey: `test-queue-${Math.random()}`,
    ensureProviderDraft: vi.fn(async () => "draft-1"),
    followDraftMessage: vi.fn(async () => undefined),
    activity: createTestActivity(),
    initialDraftMissing: false,
    providerDraftId: { current: "draft-1" },
    updateAttachments: vi.fn((next: ComposeAttachment[]) => {
      attachments = next;
      attachmentsRef.current = next;
    }),
  } as unknown as ReturnType<typeof useComposeDraft>;

  return {
    draft,
    getAttachments: () => attachments,
  };
}

function driveItem(id: string, name: string, size = 1024): RavenDriveFileItem {
  return { id, name, kind: "file", size };
}

describe("useComposeAttachments Raven Drive integration", () => {
  it("attaches three files from two folders when one download fails: names the failed file and keeps the others", async () => {
    const { draft, getAttachments } = createDraftHarness();
    fetchMock.mockImplementation(async (url: string) => {
      if (url.endsWith("/file-bad")) {
        return Response.json({ error: "Not found." }, { status: 404 });
      }
      if (url.endsWith("/file-a1")) {
        return new Response("contract bytes", {
          status: 200,
          headers: { "Content-Type": "application/pdf" },
        });
      }
      return new Response("receipt bytes", {
        status: 200,
        headers: { "Content-Type": "image/png" },
      });
    });

    const { result } = renderHook(() =>
      useComposeAttachments({
        draft,
        emailAccountId: "account-1",
        editorRef: { current: null },
        isSubmitting: false,
      }),
    );

    await act(async () => {
      await result.current.attachRavenDriveFiles([
        driveItem("file-a1", "Contract.pdf"),
        driveItem("file-bad", "Missing.pdf"),
        driveItem("file-b1", "Receipt.png"),
      ]);
    });

    expect(toastErrorMock).toHaveBeenCalledWith({
      description:
        "Missing.pdf wasn't attached because the file is no longer in Raven Drive.",
    });
    expect(uploadDraftAttachmentMock).toHaveBeenCalledTimes(2);
    expect(
      getAttachments().map((item) => ({
        filename: item.filename,
        status: item.status,
        error: item.error,
        ravenDriveFileId: item.ravenDriveFileId,
      })),
    ).toEqual([
      {
        filename: "Contract.pdf",
        status: "uploaded",
        error: undefined,
        ravenDriveFileId: "file-a1",
      },
      {
        filename: "Receipt.png",
        status: "uploaded",
        error: undefined,
        ravenDriveFileId: "file-b1",
      },
      {
        filename: "Missing.pdf",
        status: "failed",
        error:
          "Missing.pdf wasn't attached because the file is no longer in Raven Drive.",
        ravenDriveFileId: "file-bad",
      },
    ]);
  });

  it("names a file that fails draft upload while keeping the other two uploaded", async () => {
    const { draft, getAttachments } = createDraftHarness();
    fetchMock.mockImplementation(
      async () =>
        new Response("file bytes", {
          status: 200,
          headers: { "Content-Type": "application/pdf" },
        }),
    );
    const defaultUpload = uploadDraftAttachmentMock.getMockImplementation()!;
    uploadDraftAttachmentMock.mockImplementation(async (args) => {
      if (args.attachment.filename === "Broken.pdf") {
        throw new Error("Could not attach Broken.pdf.");
      }
      return defaultUpload(args);
    });

    const { result } = renderHook(() =>
      useComposeAttachments({
        draft,
        emailAccountId: "account-1",
        editorRef: { current: null },
        isSubmitting: false,
      }),
    );

    await act(async () => {
      await result.current.attachRavenDriveFiles([
        driveItem("f-1", "First.pdf"),
        driveItem("f-2", "Broken.pdf"),
        driveItem("f-3", "Third.pdf"),
      ]);
    });

    expect(toastErrorMock).toHaveBeenCalledWith({
      description: "Could not attach Broken.pdf.",
    });
    expect(
      getAttachments().map((a) => ({ filename: a.filename, status: a.status })),
    ).toEqual([
      { filename: "First.pdf", status: "uploaded" },
      { filename: "Third.pdf", status: "uploaded" },
      { filename: "Broken.pdf", status: "failed" },
    ]);
  });

  it("attaches the same Raven Drive file only once across duplicate selections and repeat picks, until removed", async () => {
    const { draft, getAttachments } = createDraftHarness();
    fetchMock.mockImplementation(
      async () =>
        new Response("same bytes", {
          status: 200,
          headers: { "Content-Type": "application/pdf" },
        }),
    );

    const { result } = renderHook(() =>
      useComposeAttachments({
        draft,
        emailAccountId: "account-1",
        editorRef: { current: null },
        isSubmitting: false,
      }),
    );

    // Same file twice in one call
    await act(async () => {
      await result.current.attachRavenDriveFiles([
        driveItem("dup-1", "Invoice.pdf"),
        driveItem("dup-1", "Invoice.pdf"),
      ]);
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(uploadDraftAttachmentMock).toHaveBeenCalledTimes(1);
    expect(getAttachments()).toHaveLength(1);

    // Picking the same file again in a second call does nothing
    await act(async () => {
      await result.current.attachRavenDriveFiles([
        driveItem("dup-1", "Invoice.pdf"),
      ]);
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(uploadDraftAttachmentMock).toHaveBeenCalledTimes(1);
    expect(getAttachments()).toHaveLength(1);

    // Removing it allows attaching it again
    await act(async () => {
      result.current.removeAttachment(getAttachments()[0]!);
    });
    expect(getAttachments()).toHaveLength(0);

    await act(async () => {
      await result.current.attachRavenDriveFiles([
        driveItem("dup-1", "Invoice.pdf"),
      ]);
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(uploadDraftAttachmentMock).toHaveBeenCalledTimes(2);
    expect(getAttachments()).toHaveLength(1);
  });

  it("names an oversized Raven Drive file before downloading while attaching the valid files in the batch", async () => {
    const { draft, getAttachments } = createDraftHarness();
    fetchMock.mockImplementation(async (url: string) => {
      if (url.endsWith("/f-small-1")) {
        return new Response(new Uint8Array(2 * 1024 * 1024), {
          status: 200,
          headers: { "Content-Type": "application/pdf" },
        });
      }
      if (url.endsWith("/f-small-2")) {
        return new Response(new Uint8Array(5 * 1024 * 1024), {
          status: 200,
          headers: { "Content-Type": "application/pdf" },
        });
      }
      throw new Error(`Unexpected download: ${url}`);
    });

    const { result } = renderHook(() =>
      useComposeAttachments({
        draft,
        emailAccountId: "account-1",
        editorRef: { current: null },
        isSubmitting: false,
      }),
    );

    await act(async () => {
      await result.current.attachRavenDriveFiles([
        driveItem("f-small-1", "Summary.pdf", 2 * 1024 * 1024),
        driveItem("f-huge", "Plan.pdf", 20 * 1024 * 1024),
        driveItem("f-small-2", "Notes.pdf", 5 * 1024 * 1024),
      ]);
    });

    expect(toastErrorMock).toHaveBeenCalledWith({
      description: "Plan.pdf is larger than 18 MB and wasn't attached.",
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(
      getAttachments().map((a) => ({ filename: a.filename, status: a.status })),
    ).toEqual([
      { filename: "Summary.pdf", status: "uploaded" },
      { filename: "Notes.pdf", status: "uploaded" },
    ]);
  });

  it("checks file count and total size per file before downloading, naming rejected ones and keeping the rest", async () => {
    const existing = Array.from({ length: 9 }, (_, index) => ({
      id: `existing-${index}`,
      draftAttachmentId: `existing-${index}`,
      filename: `Existing-${index}.txt`,
      mimeType: "text/plain",
      size: 100,
      disposition: "attachment" as const,
      status: "uploaded" as const,
    }));
    const { draft, getAttachments } = createDraftHarness(existing);

    fetchMock.mockResolvedValue(
      new Response("ok", {
        status: 200,
        headers: { "Content-Type": "text/plain" },
      }),
    );

    const { result } = renderHook(() =>
      useComposeAttachments({
        draft,
        emailAccountId: "account-1",
        editorRef: { current: null },
        isSubmitting: false,
      }),
    );

    await act(async () => {
      await result.current.attachRavenDriveFiles([
        driveItem("f-10", "Tenth.txt", 100),
        driveItem("f-11", "Eleventh.txt", 100),
      ]);
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(toastErrorMock).toHaveBeenCalledWith({
      description:
        "Eleventh.txt wasn't attached because you can attach at most 10 files.",
    });
    expect(getAttachments()).toHaveLength(10);
    expect(getAttachments().some((a) => a.filename === "Tenth.txt")).toBe(true);
    expect(getAttachments().some((a) => a.filename === "Eleventh.txt")).toBe(
      false,
    );
  });

  it("rejects only the file that pushes total attachments past 18 MB while attaching a smaller file in the same pick", async () => {
    const { draft, getAttachments } = createDraftHarness([
      {
        id: "existing-1",
        draftAttachmentId: "existing-1",
        filename: "Deck.pdf",
        mimeType: "application/pdf",
        size: 12 * 1024 * 1024,
        disposition: "attachment",
        status: "uploaded",
      },
    ]);

    fetchMock.mockResolvedValueOnce(
      new Response(new Uint8Array(3 * 1024 * 1024), {
        status: 200,
        headers: { "Content-Type": "application/pdf" },
      }),
    );

    const { result } = renderHook(() =>
      useComposeAttachments({
        draft,
        emailAccountId: "account-1",
        editorRef: { current: null },
        isSubmitting: false,
      }),
    );

    await act(async () => {
      await result.current.attachRavenDriveFiles([
        driveItem("f-over-total", "Extra.pdf", 8 * 1024 * 1024),
        driveItem("f-fits", "Fits.pdf", 3 * 1024 * 1024),
      ]);
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(toastErrorMock).toHaveBeenCalledWith({
      description:
        "Extra.pdf wasn't attached because attachments must total 18 MB or less.",
    });
    expect(getAttachments().some((a) => a.filename === "Fits.pdf")).toBe(true);
    expect(getAttachments().some((a) => a.filename === "Extra.pdf")).toBe(
      false,
    );
  });

  it("re-checks each file after download when listed size was missing or wrong, naming only the file that fails", async () => {
    const { draft, getAttachments } = createDraftHarness();
    fetchMock.mockImplementation(async (url: string) => {
      if (url.endsWith("/f-big")) {
        return new Response(
          new Uint8Array(EMAIL_ATTACHMENT_LIMITS.maxFileBytes + 1),
          {
            status: 200,
            headers: { "Content-Type": "application/zip" },
          },
        );
      }
      return new Response("good bytes", {
        status: 200,
        headers: { "Content-Type": "application/pdf" },
      });
    });

    const { result } = renderHook(() =>
      useComposeAttachments({
        draft,
        emailAccountId: "account-1",
        editorRef: { current: null },
        isSubmitting: false,
      }),
    );

    await act(async () => {
      await result.current.attachRavenDriveFiles([
        { id: "f-big", name: "Archive.zip", kind: "file" },
        { id: "f-good", name: "Good.pdf", kind: "file", size: 10 },
      ]);
    });

    expect(toastErrorMock).toHaveBeenCalledWith({
      description: "Archive.zip is larger than 18 MB and wasn't attached.",
    });
    expect(
      getAttachments().map((a) => ({
        filename: a.filename,
        status: a.status,
        error: a.error,
      })),
    ).toEqual([
      { filename: "Good.pdf", status: "uploaded", error: undefined },
      {
        filename: "Archive.zip",
        status: "failed",
        error: "Archive.zip is larger than 18 MB and wasn't attached.",
      },
    ]);
  });

  it("keeps server reasons for 413, 403, 503, and 404 while attaching the other files", async () => {
    const { draft, getAttachments } = createDraftHarness();
    fetchMock.mockImplementation(async (url: string) => {
      if (url.endsWith("/f-413")) {
        return Response.json(
          { error: "That file is over 100 MB and is too large to open here." },
          { status: 413 },
        );
      }
      if (url.endsWith("/f-403")) {
        return Response.json(
          { error: "Raven Drive can be added in settings." },
          { status: 403 },
        );
      }
      if (url.endsWith("/f-503")) {
        return Response.json(
          { error: "Raven Drive is being set up." },
          { status: 503 },
        );
      }
      return new Response("good", {
        status: 200,
        headers: { "Content-Type": "text/plain" },
      });
    });

    const { result } = renderHook(() =>
      useComposeAttachments({
        draft,
        emailAccountId: "account-1",
        editorRef: { current: null },
        isSubmitting: false,
      }),
    );

    await act(async () => {
      await result.current.attachRavenDriveFiles([
        { id: "f-413", name: "Video.mov", kind: "file" },
        { id: "f-403", name: "Off.pdf", kind: "file" },
        { id: "f-503", name: "Setup.pdf", kind: "file" },
        { id: "f-ok", name: "Ok.txt", kind: "file", size: 4 },
      ]);
    });

    expect(toastErrorMock).toHaveBeenCalledWith({
      description: "Video.mov is too large and wasn't attached.",
    });
    expect(toastErrorMock).toHaveBeenCalledWith({
      description:
        "Off.pdf wasn't attached because Raven Drive is not available.",
    });
    expect(toastErrorMock).toHaveBeenCalledWith({
      description:
        "Setup.pdf wasn't attached because Raven Drive is not available.",
    });
    expect(
      getAttachments().map((a) => ({
        filename: a.filename,
        status: a.status,
        error: a.error,
      })),
    ).toEqual([
      { filename: "Ok.txt", status: "uploaded", error: undefined },
      {
        filename: "Video.mov",
        status: "failed",
        error: "Video.mov is too large and wasn't attached.",
      },
      {
        filename: "Off.pdf",
        status: "failed",
        error: "Off.pdf wasn't attached because Raven Drive is not available.",
      },
      {
        filename: "Setup.pdf",
        status: "failed",
        error:
          "Setup.pdf wasn't attached because Raven Drive is not available.",
      },
    ]);
  });

  it("keeps device file validation unchanged in addFiles", async () => {
    const { draft, getAttachments } = createDraftHarness();
    const { result } = renderHook(() =>
      useComposeAttachments({
        draft,
        emailAccountId: "account-1",
        editorRef: { current: null },
        isSubmitting: false,
      }),
    );

    const smallFile = new File(["ok"], "Small.txt", { type: "text/plain" });
    const hugeFile = new File(
      [new Uint8Array(EMAIL_ATTACHMENT_LIMITS.maxFileBytes + 1)],
      "Huge.bin",
      { type: "application/octet-stream" },
    );

    await act(async () => {
      await result.current.addFiles([smallFile, hugeFile], "attachment");
    });

    expect(toastErrorMock).toHaveBeenCalledWith({
      description: "Attachments must be 18 MB or smaller.",
    });
    expect(getAttachments()).toHaveLength(0);
  });

  it("gives a new inline picture an id on the made-up ravenelite.local domain", async () => {
    const { draft } = createDraftHarness();
    const insertInlineImage = vi.fn(() => true);
    const editorRef = { current: { insertInlineImage } };
    URL.createObjectURL = vi.fn(() => "blob:https://app.example.test/1");
    const { result } = renderHook(() =>
      useComposeAttachments({
        draft,
        emailAccountId: "account-1",
        editorRef: editorRef as never,
        isSubmitting: false,
      }),
    );

    const photo = new File(["png"], "Photo.png", { type: "image/png" });
    const pngHeader = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0,
    ]);
    // jsdom's File cannot read its own bytes.
    photo.slice = (() => ({
      arrayBuffer: async () => pngHeader.buffer,
    })) as unknown as File["slice"];

    await act(async () => {
      await result.current.addFiles([photo], "inline");
    });

    expect(insertInlineImage).toHaveBeenCalledWith(
      expect.objectContaining({
        contentId: expect.stringMatching(/^[\w-]+@ravenelite\.local$/),
      }),
    );
  });

  it("places chosen files in the attachment list as uploading immediately with name, size, progress, and ravenDriveFileId", async () => {
    const { draft, getAttachments } = createDraftHarness();
    let enqueueChunk!: (chunk: Uint8Array) => void;
    let closeStream!: () => void;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        enqueueChunk = (chunk) => controller.enqueue(chunk);
        closeStream = () => controller.close();
      },
    });
    fetchMock.mockResolvedValueOnce(
      new Response(stream, {
        status: 200,
        headers: { "Content-Type": "application/pdf" },
      }),
    );

    const { result } = renderHook(() =>
      useComposeAttachments({
        draft,
        emailAccountId: "account-1",
        editorRef: { current: null },
        isSubmitting: false,
      }),
    );

    let attachPromise!: Promise<void>;
    act(() => {
      attachPromise = result.current.attachRavenDriveFiles([
        driveItem("drive-1", "Plan.pdf", 1000),
      ]);
    });

    // Immediately present as uploading (which blocks Send) before any bytes arrive.
    expect(getAttachments()).toEqual([
      expect.objectContaining({
        filename: "Plan.pdf",
        size: 1000,
        status: "uploading",
        ravenDriveFileId: "drive-1",
      }),
    ]);

    // First half arrives -> progress updates while still uploading.
    await act(async () => {
      enqueueChunk(new Uint8Array(500));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(getAttachments()[0]).toMatchObject({
      filename: "Plan.pdf",
      size: 1000,
      status: "uploading",
      progress: 50,
      ravenDriveFileId: "drive-1",
    });

    await act(async () => {
      enqueueChunk(new Uint8Array(500));
      closeStream();
      await attachPromise;
    });

    expect(getAttachments()[0]).toMatchObject({
      filename: "Plan.pdf",
      size: 1000,
      status: "uploaded",
      ravenDriveFileId: "drive-1",
    });
    expect(getAttachments()[0]?.progress).toBeUndefined();
  });

  it("cancels only the removed file's download while letting the other finish and upload", async () => {
    const { draft, getAttachments } = createDraftHarness();
    const pending = new Map<
      string,
      { signal?: AbortSignal; resolve: (response: Response) => void }
    >();
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      const id = url.split("/").pop()!;
      return new Promise<Response>((resolve, reject) => {
        const signal = init?.signal ?? undefined;
        pending.set(id, { signal, resolve });
        signal?.addEventListener("abort", () => {
          reject(new DOMException("Aborted", "AbortError"));
        });
      });
    });

    const { result } = renderHook(() =>
      useComposeAttachments({
        draft,
        emailAccountId: "account-1",
        editorRef: { current: null },
        isSubmitting: false,
      }),
    );

    let attachPromise!: Promise<void>;
    act(() => {
      attachPromise = result.current.attachRavenDriveFiles([
        driveItem("f-cancel", "CancelMe.pdf", 2000),
        driveItem("f-keep", "KeepMe.pdf", 3000),
      ]);
    });

    expect(getAttachments().map((a) => a.filename)).toEqual([
      "CancelMe.pdf",
      "KeepMe.pdf",
    ]);

    act(() => {
      result.current.removeAttachment(getAttachments()[0]!);
    });

    expect(pending.get("f-cancel")?.signal?.aborted).toBe(true);
    expect(pending.get("f-keep")?.signal?.aborted).toBe(false);
    expect(getAttachments().map((a) => a.filename)).toEqual(["KeepMe.pdf"]);

    await act(async () => {
      pending.get("f-keep")?.resolve(
        new Response("keep bytes", {
          status: 200,
          headers: { "Content-Type": "application/pdf" },
        }),
      );
      await attachPromise;
    });

    expect(toastErrorMock).not.toHaveBeenCalled();
    expect(uploadDraftAttachmentMock).toHaveBeenCalledTimes(1);
    expect(getAttachments()).toEqual([
      expect.objectContaining({
        filename: "KeepMe.pdf",
        status: "uploaded",
        ravenDriveFileId: "f-keep",
      }),
    ]);
  });

  it("keeps downloads running across unmount so closed or popped-out drafts still get their files, and cancels on pagehide", async () => {
    const { draft, getAttachments } = createDraftHarness();
    let capturedSignal: AbortSignal | undefined;
    let resolveFetch!: (response: Response) => void;
    fetchMock.mockImplementation((_url: string, init?: RequestInit) => {
      capturedSignal = init?.signal ?? undefined;
      return new Promise<Response>((resolve) => {
        resolveFetch = resolve;
      });
    });

    const { result, unmount } = renderHook(() =>
      useComposeAttachments({
        draft,
        emailAccountId: "account-1",
        editorRef: { current: null },
        isSubmitting: false,
      }),
    );

    let attachPromise!: Promise<void>;
    act(() => {
      attachPromise = result.current.attachRavenDriveFiles([
        driveItem("f-unmount", "KeepAfterClose.pdf", 1024),
      ]);
    });

    unmount();
    expect(capturedSignal?.aborted).toBe(false);

    await act(async () => {
      resolveFetch(
        new Response("downloaded bytes", {
          status: 200,
          headers: { "Content-Type": "application/pdf" },
        }),
      );
      await attachPromise;
    });

    expect(draft.ensureProviderDraft).toHaveBeenCalledTimes(1);
    expect(uploadDraftAttachmentMock).toHaveBeenCalledTimes(1);
    expect(getAttachments()).toEqual([
      expect.objectContaining({
        filename: "KeepAfterClose.pdf",
        status: "uploaded",
      }),
    ]);

    // Closing the browser window for good (pagehide) cancels open downloads.
    const nextHarness = createDraftHarness();
    nextHarness.draft.providerDraftId.current = undefined;
    let pagehideSignal: AbortSignal | undefined;
    let resolvePagehideFetch!: (response: Response) => void;
    fetchMock.mockImplementationOnce((_url: string, init?: RequestInit) => {
      pagehideSignal = init?.signal ?? undefined;
      return new Promise<Response>((resolve) => {
        resolvePagehideFetch = resolve;
      });
    });

    const { result: nextResult } = renderHook(() =>
      useComposeAttachments({
        draft: nextHarness.draft,
        emailAccountId: "account-1",
        editorRef: { current: null },
        isSubmitting: false,
      }),
    );

    let pagehideAttach!: Promise<void>;
    act(() => {
      pagehideAttach = nextResult.current.attachRavenDriveFiles([
        driveItem("f-gone", "Gone.pdf", 1024),
      ]);
    });

    window.dispatchEvent(new Event("pagehide"));
    expect(pagehideSignal?.aborted).toBe(true);

    await act(async () => {
      resolvePagehideFetch(
        new Response("late bytes", {
          status: 200,
          headers: { "Content-Type": "application/pdf" },
        }),
      );
      await pagehideAttach;
    });

    expect(nextHarness.draft.ensureProviderDraft).not.toHaveBeenCalled();
    expect(uploadDraftAttachmentMock).toHaveBeenCalledTimes(1);
    expect(toastErrorMock).not.toHaveBeenCalled();
  });

  it("keeps uploading a Raven Drive file that finishes downloading while Send is waiting (isSubmitting is true)", async () => {
    const { draft, getAttachments } = createDraftHarness();
    draft.providerDraftId.current = undefined;
    let resolveFetch!: (response: Response) => void;
    fetchMock.mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        }),
    );

    const { result, rerender } = renderHook(
      ({ isSubmitting }: { isSubmitting: boolean }) =>
        useComposeAttachments({
          draft,
          emailAccountId: "account-1",
          editorRef: { current: null },
          isSubmitting,
        }),
      { initialProps: { isSubmitting: false } },
    );

    let attachPromise!: Promise<void>;
    act(() => {
      attachPromise = result.current.attachRavenDriveFiles([
        driveItem("f-send", "WhileSending.pdf", 1024),
      ]);
    });

    rerender({ isSubmitting: true });

    await act(async () => {
      resolveFetch(
        new Response("downloaded bytes", {
          status: 200,
          headers: { "Content-Type": "application/pdf" },
        }),
      );
      await attachPromise;
    });

    expect(draft.ensureProviderDraft).toHaveBeenCalledTimes(1);
    expect(uploadDraftAttachmentMock).toHaveBeenCalledTimes(1);
    expect(getAttachments()).toEqual([
      expect.objectContaining({
        filename: "WhileSending.pdf",
        status: "uploaded",
        ravenDriveFileId: "f-send",
      }),
    ]);
  });

  it("lets a failed Raven Drive file be picked again and replaces the failed entry", async () => {
    const { draft, getAttachments } = createDraftHarness();
    fetchMock
      .mockResolvedValueOnce(
        Response.json({ error: "Temporary failure" }, { status: 500 }),
      )
      .mockResolvedValueOnce(
        new Response("recovered bytes", {
          status: 200,
          headers: { "Content-Type": "application/pdf" },
        }),
      );

    const { result } = renderHook(() =>
      useComposeAttachments({
        draft,
        emailAccountId: "account-1",
        editorRef: { current: null },
        isSubmitting: false,
      }),
    );

    await act(async () => {
      await result.current.attachRavenDriveFiles([
        driveItem("f-retry", "Retry.pdf", 1024),
      ]);
    });

    expect(getAttachments()).toEqual([
      expect.objectContaining({
        filename: "Retry.pdf",
        status: "failed",
        error: "Could not attach Retry.pdf.",
        ravenDriveFileId: "f-retry",
      }),
    ]);

    await act(async () => {
      await result.current.attachRavenDriveFiles([
        driveItem("f-retry", "Retry.pdf", 1024),
      ]);
    });

    expect(getAttachments()).toEqual([
      expect.objectContaining({
        filename: "Retry.pdf",
        status: "uploaded",
        ravenDriveFileId: "f-retry",
      }),
    ]);
  });

  it("does not abort open downloads merely because isDiscarding is true, and cancels them on cancelDriveDownloads", async () => {
    const { draft, getAttachments } = createDraftHarness();
    let capturedSignal: AbortSignal | undefined;
    let resolveFetch!: (response: Response) => void;
    fetchMock.mockImplementation((_url: string, init?: RequestInit) => {
      capturedSignal = init?.signal ?? undefined;
      return new Promise<Response>((resolve) => {
        resolveFetch = resolve;
      });
    });

    const { result, rerender } = renderHook(
      ({ isDiscarding }: { isDiscarding: boolean }) =>
        useComposeAttachments({
          draft: { ...draft, isDiscarding },
          emailAccountId: "account-1",
          editorRef: { current: null },
          isSubmitting: false,
        }),
      { initialProps: { isDiscarding: false } },
    );

    let attachPromise!: Promise<void>;
    act(() => {
      attachPromise = result.current.attachRavenDriveFiles([
        driveItem("f-discard", "KeepGoing.pdf", 1024),
      ]);
    });

    rerender({ isDiscarding: true });
    expect(capturedSignal?.aborted).toBe(false);

    rerender({ isDiscarding: false });
    await act(async () => {
      resolveFetch(
        new Response("file bytes", {
          status: 200,
          headers: { "Content-Type": "application/pdf" },
        }),
      );
      await attachPromise;
    });

    expect(uploadDraftAttachmentMock).toHaveBeenCalledTimes(1);
    expect(getAttachments()).toEqual([
      expect.objectContaining({
        filename: "KeepGoing.pdf",
        status: "uploaded",
      }),
    ]);

    // Direct cancellation (used when send delivery begins) aborts open downloads.
    draft.providerDraftId.current = undefined;
    (draft.ensureProviderDraft as ReturnType<typeof vi.fn>).mockClear();
    uploadDraftAttachmentMock.mockClear();
    let sendSignal: AbortSignal | undefined;
    let resolveSendFetch!: (response: Response) => void;
    fetchMock.mockImplementationOnce((_url: string, init?: RequestInit) => {
      sendSignal = init?.signal ?? undefined;
      return new Promise<Response>((resolve) => {
        resolveSendFetch = resolve;
      });
    });

    let sendAttachPromise!: Promise<void>;
    act(() => {
      sendAttachPromise = result.current.attachRavenDriveFiles([
        driveItem("f-sent", "Sent.pdf", 1024),
      ]);
    });

    act(() => {
      result.current.cancelDriveDownloads();
    });
    expect(sendSignal?.aborted).toBe(true);

    await act(async () => {
      resolveSendFetch(
        new Response("late bytes", {
          status: 200,
          headers: { "Content-Type": "application/pdf" },
        }),
      );
      await sendAttachPromise;
    });

    expect(draft.ensureProviderDraft).not.toHaveBeenCalled();
    expect(uploadDraftAttachmentMock).not.toHaveBeenCalled();
    expect(toastErrorMock).not.toHaveBeenCalled();
  });

  it("downloads at most two Raven Drive files at a time and skips fetching a queued file that is removed", async () => {
    const { draft, getAttachments } = createDraftHarness();
    let inFlight = 0;
    let peakInFlight = 0;
    const resolvers = new Map<string, () => void>();
    const fetchedIds: string[] = [];

    fetchMock.mockImplementation((url: string) => {
      const id = url.split("/").pop()!;
      fetchedIds.push(id);
      inFlight += 1;
      peakInFlight = Math.max(peakInFlight, inFlight);
      return new Promise<Response>((resolve) => {
        resolvers.set(id, () => {
          inFlight -= 1;
          resolve(
            new Response(`bytes-${id}`, {
              status: 200,
              headers: { "Content-Type": "text/plain" },
            }),
          );
        });
      });
    });

    const { result } = renderHook(() =>
      useComposeAttachments({
        draft,
        emailAccountId: "account-1",
        editorRef: { current: null },
        isSubmitting: false,
      }),
    );

    let attachPromise!: Promise<void>;
    act(() => {
      attachPromise = result.current.attachRavenDriveFiles([
        driveItem("f-1", "One.txt", 10),
        driveItem("f-2", "Two.txt", 10),
        driveItem("f-3", "Three.txt", 10),
        driveItem("f-4", "Four.txt", 10),
        driveItem("f-5", "Five.txt", 10),
      ]);
    });

    expect(inFlight).toBe(2);
    expect(peakInFlight).toBe(2);
    expect(fetchedIds).toEqual(["f-1", "f-2"]);

    // Remove queued f-4 before it starts downloading.
    const fourth = getAttachments().find((a) => a.ravenDriveFileId === "f-4")!;
    act(() => {
      result.current.removeAttachment(fourth);
    });

    // Resolve downloads one by one as slots open.
    for (const id of ["f-1", "f-2", "f-3", "f-5"]) {
      await act(async () => {
        resolvers.get(id)?.();
        await Promise.resolve();
        await Promise.resolve();
      });
    }
    await act(async () => {
      await attachPromise;
    });

    expect(peakInFlight).toBe(2);
    expect(fetchedIds).toEqual(["f-1", "f-2", "f-3", "f-5"]);
    expect(getAttachments().map((a) => a.filename)).toEqual([
      "One.txt",
      "Two.txt",
      "Three.txt",
      "Five.txt",
    ]);
  });

  it("never downloads ten 90 MB files and stops reading a streaming file that lies about its size", async () => {
    const { draft, getAttachments } = createDraftHarness();
    const { result } = renderHook(() =>
      useComposeAttachments({
        draft,
        emailAccountId: "account-1",
        editorRef: { current: null },
        isSubmitting: false,
      }),
    );

    const tenHuge = Array.from({ length: 10 }, (_, index) =>
      driveItem(`huge-${index}`, `Big-${index}.zip`, 90 * 1024 * 1024),
    );
    await act(async () => {
      await result.current.attachRavenDriveFiles(tenHuge);
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(toastErrorMock).toHaveBeenCalledTimes(10);
    expect(getAttachments()).toHaveLength(0);

    toastErrorMock.mockClear();

    // Now pick a file whose listing omits size and whose stream exceeds 18 MB alongside a small file.
    const chunkSize = 1024 * 1024;
    let chunksPulled = 0;
    let streamCancelled = false;
    const hugeStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunksPulled += 1;
        if (chunksPulled > 40) {
          controller.close();
          return;
        }
        controller.enqueue(new Uint8Array(chunkSize));
      },
      cancel() {
        streamCancelled = true;
      },
    });
    fetchMock.mockImplementation(async (url: string) => {
      if (url.endsWith("/lying-1")) {
        return new Response(hugeStream, {
          status: 200,
          headers: { "Content-Type": "application/octet-stream" },
        });
      }
      return new Response("small", {
        status: 200,
        headers: { "Content-Type": "text/plain" },
      });
    });

    await act(async () => {
      await result.current.attachRavenDriveFiles([
        { id: "lying-1", name: "Lying.bin", kind: "file" },
        { id: "small-1", name: "Small.txt", kind: "file", size: 5 },
      ]);
    });

    expect(streamCancelled).toBe(true);
    expect(chunksPulled).toBeLessThanOrEqual(20);
    expect(toastErrorMock).toHaveBeenCalledWith({
      description: "Lying.bin is larger than 18 MB and wasn't attached.",
    });
    expect(
      getAttachments().map((a) => ({
        filename: a.filename,
        status: a.status,
        error: a.error,
      })),
    ).toEqual([
      { filename: "Small.txt", status: "uploaded", error: undefined },
      {
        filename: "Lying.bin",
        status: "failed",
        error: "Lying.bin is larger than 18 MB and wasn't attached.",
      },
    ]);
  });

  it("notifies onDriveUnavailable when a download returns 403 or 503", async () => {
    const { draft } = createDraftHarness();
    const onDriveUnavailable = vi.fn();
    fetchMock.mockResolvedValueOnce(
      Response.json(
        { error: "Raven Drive can be added in settings." },
        { status: 403 },
      ),
    );

    const { result } = renderHook(() =>
      useComposeAttachments({
        draft,
        emailAccountId: "account-1",
        editorRef: { current: null },
        isSubmitting: false,
        onDriveUnavailable,
      }),
    );

    await act(async () => {
      await result.current.attachRavenDriveFiles([
        driveItem("f-off", "Plan.pdf", 1024),
      ]);
    });

    expect(onDriveUnavailable).toHaveBeenCalledTimes(1);
    expect(toastErrorMock).toHaveBeenCalledWith({
      description:
        "Plan.pdf wasn't attached because Raven Drive is not available.",
    });
  });

  it("does not re-attach a Raven Drive file that a reopened draft already holds with the same name and size", async () => {
    const { draft, getAttachments } = createDraftHarness([
      {
        id: "reopened-att-1",
        draftAttachmentId: "reopened-att-1",
        filename: "Proposal.pdf",
        mimeType: "application/pdf",
        size: 4096,
        disposition: "attachment",
        status: "uploaded",
      },
    ]);

    fetchMock.mockResolvedValueOnce(
      new Response(new Uint8Array(8192), {
        status: 200,
        headers: { "Content-Type": "application/pdf" },
      }),
    );

    const { result } = renderHook(() =>
      useComposeAttachments({
        draft,
        emailAccountId: "account-1",
        editorRef: { current: null },
        isSubmitting: false,
      }),
    );

    await act(async () => {
      await result.current.attachRavenDriveFiles([
        driveItem("drive-same", "Proposal.pdf", 4096),
        driveItem("drive-updated", "Proposal.pdf", 8192),
      ]);
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]![0]).toContain("/drive-updated");
    expect(
      getAttachments().map((a) => ({ name: a.filename, size: a.size })),
    ).toEqual([
      { name: "Proposal.pdf", size: 4096 },
      { name: "Proposal.pdf", size: 8192 },
    ]);
  });

  it("does not attach the same Raven Drive file twice after reopening an Outlook draft with a different reported size", async () => {
    const first = createDraftHarness();
    fetchMock.mockResolvedValueOnce(
      new Response(new Uint8Array(4096), {
        status: 200,
        headers: { "Content-Type": "application/pdf" },
      }),
    );

    const { result: firstComposer } = renderHook(() =>
      useComposeAttachments({
        draft: first.draft,
        emailAccountId: "account-1",
        editorRef: { current: null },
        isSubmitting: false,
      }),
    );

    await act(async () => {
      await firstComposer.current.attachRavenDriveFiles([
        driveItem("drive-outlook-1", "Proposal.pdf", 4096),
      ]);
    });

    // Save stored attachment references as the local draft does, then reopen
    // against Outlook reporting an encoded/different byte size (5461 vs 4096).
    const storedRefs = first.getAttachments().flatMap(toAttachmentReference);
    const reopenedAttachments = mergeDraftAttachments(
      storedRefs.map((ref) => ({ ...ref, status: "uploaded" as const })),
      [
        {
          id: storedRefs[0]!.draftAttachmentId,
          filename: "Proposal.pdf",
          mimeType: "application/pdf",
          size: 5461,
          disposition: "attachment",
          messageId: "outlook-msg-1",
          providerAttachmentId: storedRefs[0]!.draftAttachmentId,
        },
      ],
    );

    const reopened = createDraftHarness(reopenedAttachments);
    const { result: reopenedComposer } = renderHook(() =>
      useComposeAttachments({
        draft: reopened.draft,
        emailAccountId: "account-1",
        editorRef: { current: null },
        isSubmitting: false,
      }),
    );

    await act(async () => {
      await reopenedComposer.current.attachRavenDriveFiles([
        driveItem("drive-outlook-1", "Proposal.pdf", 4096),
      ]);
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(reopened.getAttachments()).toHaveLength(1);
    expect(reopened.getAttachments()[0]).toMatchObject({
      filename: "Proposal.pdf",
      size: 5461,
      ravenDriveFileId: "drive-outlook-1",
    });
  });
});
