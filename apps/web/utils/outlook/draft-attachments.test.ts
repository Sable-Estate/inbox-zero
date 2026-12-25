import { beforeEach, describe, expect, it, vi } from "vitest";
import { createScopedLogger } from "@/utils/logger";
import { uploadResumableChunks } from "@/utils/outlook/upload-session";
import { DRAFT_ATTACHMENT_DIRECT_UPLOAD_LIMIT_BYTES } from "@/utils/email/draft-attachment-upload";
import type { OutlookClient } from "@/utils/outlook/client";
import {
  addOutlookDraftAttachment,
  createOutlookDraftAttachmentUploadSession,
  listOutlookDraftAttachments,
  removeOutlookDraftAttachment,
} from "./draft-attachments";

vi.mock("@/utils/outlook/upload-session", () => ({
  uploadResumableChunks: vi.fn(),
}));

const logger = createScopedLogger("outlook-draft-attachments-test");
const api = vi.fn();
const request = {
  post: vi.fn(),
  get: vi.fn(),
  delete: vi.fn(),
  select: vi.fn(),
};
const client = { getClient: () => ({ api }) } as unknown as OutlookClient;

const smallFile = {
  id: "file-1",
  filename: "notes.txt",
  mimeType: "text/plain",
  size: 5,
  disposition: "attachment" as const,
};

describe("Outlook draft attachments", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    request.get.mockReset();
    request.post.mockReset();
    api.mockReturnValue(request);
    request.select.mockReturnValue(request);
  });

  it("posts a small file to the draft as one attachment", async () => {
    request.post.mockResolvedValue({ id: "graph-att-1" });
    const id = await addOutlookDraftAttachment({
      client,
      draftId: "draft-1",
      attachment: { ...smallFile, content: Buffer.from("notes") },
      logger,
    });
    expect(id).toBe("graph-att-1");
    expect(api).toHaveBeenCalledWith("/me/messages/draft-1/attachments");
    expect(request.post).toHaveBeenCalledWith({
      "@odata.type": "#microsoft.graph.fileAttachment",
      name: "notes.txt",
      contentType: "text/plain",
      contentBytes: Buffer.from("notes").toString("base64"),
    });
  });

  it("marks an inline image so the body can reference it", async () => {
    request.post.mockResolvedValue({ id: "graph-att-2" });
    await addOutlookDraftAttachment({
      client,
      draftId: "draft-1",
      attachment: {
        ...smallFile,
        filename: "photo.png",
        mimeType: "image/png",
        disposition: "inline",
        contentId: "photo@inboxzero.local",
        content: Buffer.from("png"),
      },
      logger,
    });
    expect(request.post).toHaveBeenCalledWith(
      expect.objectContaining({
        isInline: true,
        contentId: "photo@inboxzero.local",
      }),
    );
  });

  it("opens an upload session for a large file and returns only its URL", async () => {
    request.post.mockResolvedValue({
      uploadUrl: "https://outlook.office.com/upload/session-1",
    });
    const size = DRAFT_ATTACHMENT_DIRECT_UPLOAD_LIMIT_BYTES + 1;
    await expect(
      createOutlookDraftAttachmentUploadSession({
        client,
        draftId: "draft-1",
        attachment: { ...smallFile, size },
        logger,
      }),
    ).resolves.toBe("https://outlook.office.com/upload/session-1");
    expect(api).toHaveBeenCalledWith(
      "/me/messages/draft-1/attachments/createUploadSession",
    );
    expect(request.post).toHaveBeenCalledWith({
      AttachmentItem: {
        attachmentType: "file",
        name: "notes.txt",
        contentType: "text/plain",
        size,
      },
    });
  });

  it("10 MB file to Outlook uses the upload session, not one post", async () => {
    const content = Buffer.alloc(10 * 1024 * 1024);
    request.get.mockResolvedValueOnce({ value: [] }).mockResolvedValueOnce({
      value: [
        {
          id: "graph-att-big",
          name: "notes.txt",
          contentType: "text/plain",
          size: content.length,
        },
      ],
    });
    request.post.mockResolvedValue({
      uploadUrl: "https://outlook.office.com/upload/session-1",
    });

    const id = await addOutlookDraftAttachment({
      client,
      draftId: "draft-1",
      attachment: { ...smallFile, size: content.length, content },
      logger,
    });

    expect(id).toBe("graph-att-big");
    expect(api).toHaveBeenCalledWith(
      "/me/messages/draft-1/attachments/createUploadSession",
    );
    expect(api).not.toHaveBeenCalledWith(
      "/me/messages/draft-1/attachments",
      undefined,
    );
    expect(request.post).toHaveBeenCalledTimes(1);
    const upload = vi.mocked(uploadResumableChunks).mock.calls[0][0];
    expect(upload.uploadUrl).toBe(
      "https://outlook.office.com/upload/session-1",
    );
    expect(upload.content === content).toBe(true);
  });

  it("an uploaded file is not reported as failed because the listing after it failed", async () => {
    const content = Buffer.alloc(10 * 1024 * 1024);
    request.get
      .mockResolvedValueOnce({ value: [] })
      .mockRejectedValueOnce(new Error("listing failed"));
    request.post.mockResolvedValue({
      uploadUrl: "https://outlook.office.com/upload/session-1",
    });
    vi.mocked(uploadResumableChunks).mockResolvedValue({
      kind: "complete",
      response: Response.json({ id: "graph-att-big" }),
    });

    await expect(
      addOutlookDraftAttachment({
        client,
        draftId: "draft-1",
        attachment: { ...smallFile, size: content.length, content },
        logger,
      }),
    ).resolves.toBe("graph-att-big");
  });

  it("reports each uploaded part to the caller", async () => {
    const content = Buffer.alloc(10 * 1024 * 1024);
    request.get.mockResolvedValue({ value: [] });
    request.post.mockResolvedValue({
      uploadUrl: "https://outlook.office.com/upload/session-1",
    });
    vi.mocked(uploadResumableChunks).mockResolvedValue({
      kind: "complete",
      response: Response.json({ id: "graph-att-big" }),
    });
    const onProgress = vi.fn();
    await addOutlookDraftAttachment({
      client,
      draftId: "draft-1",
      attachment: { ...smallFile, size: content.length, content },
      logger,
      onProgress,
    });
    expect(vi.mocked(uploadResumableChunks).mock.calls[0][0].onProgress).toBe(
      onProgress,
    );
  });

  it("treats removing an attachment that is already gone as done", async () => {
    request.delete.mockRejectedValue(
      Object.assign(new Error("Not found"), {
        statusCode: 404,
        code: "ErrorItemNotFound",
      }),
    );
    await expect(
      removeOutlookDraftAttachment({
        client,
        draftId: "draft-1",
        attachmentId: "graph-att-1",
        logger,
      }),
    ).resolves.toBeUndefined();
  });

  it("lists inline attachments with their content ids", async () => {
    request.get.mockResolvedValue({
      value: [
        {
          id: "graph-att-1",
          name: "photo.png",
          contentType: "image/png",
          size: 10,
          isInline: true,
          contentId: "photo@inboxzero.local",
        },
      ],
    });
    await expect(
      listOutlookDraftAttachments({ client, draftId: "draft-1", logger }),
    ).resolves.toEqual([
      {
        id: "graph-att-1",
        filename: "photo.png",
        mimeType: "image/png",
        size: 10,
        disposition: "inline",
        contentId: "photo@inboxzero.local",
        messageId: "draft-1",
        providerAttachmentId: "graph-att-1",
      },
    ]);
  });
});
