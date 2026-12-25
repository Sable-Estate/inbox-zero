// @vitest-environment jsdom
import { EMAIL_ATTACHMENT_LIMITS } from "@inboxzero/email-editor/core";
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RavenDriveFileItem } from "@/app/api/user/raven-drive/files/route";
import type { ComposeAttachment } from "./compose-attachments";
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

function createDraftHarness() {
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

  const draft = {
    attachmentsRef,
    draftQueueKey: `test-queue-${Math.random()}`,
    ensureProviderDraft: vi.fn(async () => "draft-1"),
    followDraftMessage: vi.fn(async () => undefined),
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

    const onDownloadsComplete = vi.fn();
    const { result } = renderHook(() =>
      useComposeAttachments({
        draft,
        emailAccountId: "account-1",
        editorRef: { current: null },
        isSubmitting: false,
      }),
    );

    await act(async () => {
      await result.current.attachRavenDriveFiles(
        [
          driveItem("file-a1", "Contract.pdf"),
          driveItem("file-bad", "Missing.pdf"),
          driveItem("file-b1", "Receipt.png"),
        ],
        { onDownloadsComplete },
      );
    });

    expect(onDownloadsComplete).toHaveBeenCalledTimes(1);
    expect(toastErrorMock).toHaveBeenCalledWith({
      description: "Could not attach Missing.pdf.",
    });
    expect(uploadDraftAttachmentMock).toHaveBeenCalledTimes(2);
    expect(
      getAttachments().map((item) => ({
        filename: item.filename,
        mimeType: item.mimeType,
        status: item.status,
        ravenDriveFileId: item.ravenDriveFileId,
      })),
    ).toEqual([
      {
        filename: "Contract.pdf",
        mimeType: "application/pdf",
        status: "uploaded",
        ravenDriveFileId: "file-a1",
      },
      {
        filename: "Receipt.png",
        mimeType: "image/png",
        status: "uploaded",
        ravenDriveFileId: "file-b1",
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

  it("applies the same email size limit check as a device file when a Raven Drive file exceeds 18 MB", async () => {
    const { draft, getAttachments } = createDraftHarness();
    const oversized = new Uint8Array(EMAIL_ATTACHMENT_LIMITS.maxFileBytes + 1);
    fetchMock.mockResolvedValueOnce(
      new Response(oversized, {
        status: 200,
        headers: { "Content-Type": "application/zip" },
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
        driveItem("big-1", "Archive.zip", oversized.byteLength),
      ]);
    });

    expect(toastErrorMock).toHaveBeenCalledWith({
      description: "Attachments must be 18 MB or smaller.",
    });
    expect(uploadDraftAttachmentMock).not.toHaveBeenCalled();
    expect(getAttachments()).toHaveLength(0);
  });
});
