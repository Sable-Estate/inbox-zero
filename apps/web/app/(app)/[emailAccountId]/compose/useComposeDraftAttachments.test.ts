// @vitest-environment jsdom
import { renderHook, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import type { StoredReplyDraft } from "@/utils/mail-engine/reply-drafts";
import { fetchDraftAttachments } from "./upload-draft-attachment";
import { useComposeDraftAttachments } from "./useComposeDraftAttachments";

vi.mock("./upload-draft-attachment", () => ({
  fetchDraftAttachments: vi.fn(),
  readDraftAttachmentBytes: vi.fn(),
  resolveDraftId: vi.fn(),
}));

beforeEach(() => {
  vi.clearAllMocks();
});

// The mailbox is the truth for files already on the draft.
it("lists the mailbox draft's files for a draft that kept references", async () => {
  vi.mocked(fetchDraftAttachments).mockResolvedValue({
    messageId: "draft-message-1",
    attachments: [
      {
        id: "file-1",
        filename: "report.pdf",
        mimeType: "application/pdf",
        size: 1200,
        disposition: "attachment",
        messageId: "draft-message-1",
        providerAttachmentId: "provider-file-1",
      },
    ],
  });

  const { result } = renderHook(() =>
    useComposeDraftAttachments({
      emailAccountId: "account-1",
      sessionKey: "account-1:thread-1:message-1:reply",
      storedDraft: storedDraft({
        providerDraftId: "draft-1",
        attachments: [
          {
            id: "local-1",
            filename: "report.pdf",
            mimeType: "application/pdf",
            size: 1200,
            disposition: "attachment",
            draftAttachmentId: "file-1",
          },
        ],
      }),
      loadMailboxDraft: false,
      enabled: true,
    }),
  );

  await waitFor(() => expect(result.current.isLoading).toBe(false));
  expect(fetchDraftAttachments).toHaveBeenCalledWith(
    expect.objectContaining({
      emailAccountId: "account-1",
      draftId: "draft-1",
    }),
  );
  expect(result.current.draftId).toBe("draft-1");
  expect(result.current.attachments).toEqual([
    expect.objectContaining({
      filename: "report.pdf",
      draftAttachmentId: "file-1",
      status: "uploaded",
    }),
  ]);
});

// A draft with no files opens at once rather than waiting on the mailbox.
it("does not ask the mailbox for a draft without files", () => {
  const { result } = renderHook(() =>
    useComposeDraftAttachments({
      emailAccountId: "account-1",
      sessionKey: "account-1:thread-1:message-1:reply",
      storedDraft: storedDraft({ providerDraftId: "draft-1", attachments: [] }),
      loadMailboxDraft: false,
      enabled: true,
    }),
  );

  expect(result.current.isLoading).toBe(false);
  expect(result.current.attachments).toEqual([]);
  expect(fetchDraftAttachments).not.toHaveBeenCalled();
});

// Each save of an open draft is a new mailbox copy. One that now carries the
// file the user just attached must not send the open composer back to loading.
it("stays ready when a later save of the open draft has files", () => {
  const { result, rerender } = renderHook(
    (props: { loadMailboxDraft: boolean; providerDraftMessageId?: string }) =>
      useComposeDraftAttachments({
        emailAccountId: "account-1",
        sessionKey: "account-1:thread-1:message-1:reply",
        storedDraft: storedDraft({ attachments: [] }),
        enabled: true,
        ...props,
      }),
    { initialProps: { loadMailboxDraft: false } },
  );
  expect(result.current.isLoading).toBe(false);

  rerender({ loadMailboxDraft: true, providerDraftMessageId: "draft-copy-2" });

  expect(result.current.isLoading).toBe(false);
  expect(fetchDraftAttachments).not.toHaveBeenCalled();
});

it("keeps ravenDriveFileId when reopening an Outlook draft whose reported attachment size differs", async () => {
  vi.mocked(fetchDraftAttachments).mockResolvedValue({
    messageId: "outlook-draft-1",
    attachments: [
      {
        id: "outlook-att-1",
        filename: "Proposal.pdf",
        mimeType: "application/pdf",
        size: 5461,
        disposition: "attachment",
        messageId: "outlook-draft-1",
        providerAttachmentId: "outlook-att-1",
      },
    ],
  });

  const { result } = renderHook(() =>
    useComposeDraftAttachments({
      emailAccountId: "account-1",
      sessionKey: "account-1:thread-outlook:message-1:reply",
      storedDraft: storedDraft({
        providerDraftId: "outlook-draft-1",
        attachments: [
          {
            id: "local-1",
            filename: "Proposal.pdf",
            mimeType: "application/pdf",
            size: 4096,
            disposition: "attachment",
            draftAttachmentId: "outlook-att-1",
            ravenDriveFileId: "drive-file-outlook-1",
          },
        ],
      }),
      loadMailboxDraft: false,
      enabled: true,
    }),
  );

  await waitFor(() => expect(result.current.isLoading).toBe(false));
  expect(result.current.attachments).toEqual([
    expect.objectContaining({
      id: "local-1",
      filename: "Proposal.pdf",
      size: 5461,
      draftAttachmentId: "outlook-att-1",
      ravenDriveFileId: "drive-file-outlook-1",
      status: "uploaded",
    }),
  ]);
});

it("holds Send back only when a failed listing leaves no stored list of files", async () => {
  vi.mocked(fetchDraftAttachments).mockRejectedValue(new Error("offline"));
  const stored = renderHook(() =>
    useComposeDraftAttachments({
      emailAccountId: "account-1",
      sessionKey: "with-list",
      storedDraft: storedDraft({
        providerDraftId: "draft-1",
        attachments: [
          {
            id: "local-1",
            filename: "report.pdf",
            mimeType: "application/pdf",
            size: 1200,
            disposition: "attachment",
            draftAttachmentId: "file-1",
          },
        ],
      }),
      loadMailboxDraft: false,
      enabled: true,
    }),
  );
  await waitFor(() => expect(stored.result.current.isLoading).toBe(false));
  expect(stored.result.current.listFailed).toBe(false);
  expect(stored.result.current.attachments).toHaveLength(1);

  const none = renderHook(() =>
    useComposeDraftAttachments({
      emailAccountId: "account-1",
      sessionKey: "no-list",
      providerDraftMessageId: "draft-message-1",
      storedDraft: storedDraft({ providerDraftId: "draft-1", attachments: [] }),
      loadMailboxDraft: true,
      enabled: true,
    }),
  );
  await waitFor(() => expect(none.result.current.isLoading).toBe(false));
  expect(none.result.current.listFailed).toBe(true);
});

function storedDraft(
  content: Partial<NonNullable<StoredReplyDraft["content"]>>,
): StoredReplyDraft {
  return {
    emailAccountId: "account-1",
    threadId: "thread-1",
    messageId: "message-1:reply",
    revision: 1,
    updatedAt: 1,
    content: {
      values: { to: "ada@example.com", subject: "Hello" },
      draft: {
        editableHtml: "<p>Hello</p>",
        mode: "original",
        quotedHtml: "",
        signatureHtml: "",
      },
      preservedBlocks: [],
      attachments: [],
      ...content,
    },
  };
}
