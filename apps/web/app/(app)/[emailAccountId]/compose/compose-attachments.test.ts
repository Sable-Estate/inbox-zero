import { EMAIL_ATTACHMENT_LIMITS } from "@inboxzero/email-editor/core";
import { describe, expect, it } from "vitest";
import type { DraftAttachment } from "@/utils/email/types";
import {
  checkSingleAttachmentLimits,
  type ComposeAttachment,
  isDriveFileAttached,
  mergeDraftAttachments,
  toAttachmentReference,
} from "./compose-attachments";

const preview = { url: "blob:preview", blob: new Blob(["image"]) };

describe("toAttachmentReference", () => {
  it("keeps only a reference to files already on the mailbox draft", () => {
    const stored = [
      attachment({
        id: "photo",
        status: "uploaded",
        draftAttachmentId: "graph-1",
        preview,
        managed: true,
        disposition: "inline",
        contentId: "photo@inboxzero.local",
      }),
      attachment({ id: "uploading", status: "uploading" }),
      attachment({ id: "failed", status: "failed", error: "Too large" }),
    ].flatMap(toAttachmentReference);

    expect(stored).toEqual([
      {
        id: "photo",
        filename: "photo.png",
        mimeType: "image/png",
        size: 10,
        disposition: "inline",
        contentId: "photo@inboxzero.local",
        draftAttachmentId: "graph-1",
      },
    ]);
    expect(JSON.stringify(stored)).not.toMatch(/blob:|contentBase64/);
  });
});

describe("mergeDraftAttachments", () => {
  it("keeps the local id of a file Outlook gave its own id", () => {
    const merged = mergeDraftAttachments(
      [
        attachment({
          id: "local-1",
          status: "uploaded",
          draftAttachmentId: "graph-1",
        }),
      ],
      [listed({ id: "graph-1" })],
    );
    expect(merged).toEqual([
      expect.objectContaining({
        id: "local-1",
        draftAttachmentId: "graph-1",
        status: "uploaded",
      }),
    ]);
  });

  it("adds files the draft carries that the composer didn't attach", () => {
    const merged = mergeDraftAttachments(
      [],
      [listed({ id: "forwarded", filename: "report.pdf" })],
    );
    expect(merged).toEqual([
      expect.objectContaining({
        id: "forwarded",
        filename: "report.pdf",
        status: "uploaded",
      }),
    ]);
  });

  it("keeps files still uploading and drops ones no longer on the draft", () => {
    const merged = mergeDraftAttachments(
      [
        attachment({
          id: "gone",
          status: "uploaded",
          draftAttachmentId: "gone",
        }),
        attachment({ id: "pending", status: "uploading" }),
      ],
      [],
    );
    expect(merged.map((item) => item.id)).toEqual(["pending"]);
  });

  it("keeps an inline image's preview when Gmail renumbers it", () => {
    const merged = mergeDraftAttachments(
      [
        attachment({
          id: "photo",
          status: "uploaded",
          draftAttachmentId: "old-gmail-id",
          disposition: "inline",
          contentId: "photo@inboxzero.local",
          preview,
          managed: true,
        }),
      ],
      [
        listed({
          id: "new-id",
          disposition: "inline",
          contentId: "photo@inboxzero.local",
        }),
      ],
    );
    expect(merged).toEqual([
      expect.objectContaining({
        id: "photo",
        draftAttachmentId: "new-id",
        preview,
        managed: true,
      }),
    ]);
  });

  it("never gives one of two same-named, same-sized files the other's Raven Drive mark", () => {
    const merged = mergeDraftAttachments(
      [
        attachment({
          id: "local-a",
          draftAttachmentId: "old-a",
          ravenDriveFileId: "drive-a",
        }),
        attachment({ id: "local-b", draftAttachmentId: "old-b" }),
      ],
      [listed({ id: "new-1" }), listed({ id: "new-2" })],
    );
    expect(merged.map((item) => item.ravenDriveFileId)).toEqual([
      undefined,
      undefined,
    ]);
  });

  it("still recognises a single file by name and size after new ids", () => {
    const merged = mergeDraftAttachments(
      [
        attachment({
          id: "local-a",
          draftAttachmentId: "old-a",
          ravenDriveFileId: "drive-a",
        }),
      ],
      [listed({ id: "new-1" })],
    );
    expect(merged[0]).toMatchObject({
      id: "local-a",
      ravenDriveFileId: "drive-a",
    });
  });

  it("keeps ravenDriveFileId across draft merges and stored references without leaking progress", () => {
    const merged = mergeDraftAttachments(
      [
        attachment({
          id: "local-drive-1",
          draftAttachmentId: "graph-drive-1",
          ravenDriveFileId: "drive-file-9",
          size: 4096,
          progress: 50,
        }),
      ],
      [listed({ id: "graph-drive-1", filename: "deck.pdf", size: 5461 })],
    );

    expect(merged[0]?.ravenDriveFileId).toBe("drive-file-9");
    expect(merged[0]?.size).toBe(5461);
    expect(merged[0]?.progress).toBeUndefined();
    expect(toAttachmentReference({ ...merged[0]!, progress: 50 })).toEqual([
      {
        id: "local-drive-1",
        filename: "deck.pdf",
        mimeType: "image/png",
        size: 5461,
        disposition: "attachment",
        draftAttachmentId: "graph-drive-1",
        ravenDriveFileId: "drive-file-9",
      },
    ]);
  });
});

function attachment(overrides: Partial<ComposeAttachment>): ComposeAttachment {
  return {
    id: "file",
    filename: "photo.png",
    mimeType: "image/png",
    size: 10,
    disposition: "attachment",
    status: "uploaded",
    ...overrides,
  };
}

function listed(overrides: Partial<DraftAttachment>): DraftAttachment {
  return {
    id: "file",
    filename: "photo.png",
    mimeType: "image/png",
    size: 10,
    disposition: "attachment",
    messageId: "message-1",
    providerAttachmentId: "provider-file",
    ...overrides,
  };
}

describe("checkSingleAttachmentLimits", () => {
  it("reports file_too_large, too_many_files, and total_too_large for one candidate at a time", () => {
    expect(
      checkSingleAttachmentLimits({
        existing: [],
        candidate: {
          filename: "Plan.pdf",
          size: EMAIL_ATTACHMENT_LIMITS.maxFileBytes + 1,
        },
      }),
    ).toEqual({ valid: false, reason: "file_too_large" });

    const tenFiles = Array.from(
      { length: EMAIL_ATTACHMENT_LIMITS.maxFiles },
      () => ({ size: 100 }),
    );
    expect(
      checkSingleAttachmentLimits({
        existing: tenFiles,
        candidate: { filename: "Eleventh.pdf", size: 100 },
      }),
    ).toEqual({ valid: false, reason: "too_many_files" });

    expect(
      checkSingleAttachmentLimits({
        existing: [{ size: 12 * 1024 * 1024 }],
        candidate: { filename: "Big.pdf", size: 8 * 1024 * 1024 },
      }),
    ).toEqual({ valid: false, reason: "total_too_large" });

    expect(
      checkSingleAttachmentLimits({
        existing: [{ size: 12 * 1024 * 1024 }],
        candidate: { filename: "Small.pdf", size: 2 * 1024 * 1024 },
      }),
    ).toEqual({ valid: true });

    // Missing size still passes pre-download check when count allows.
    expect(
      checkSingleAttachmentLimits({
        existing: [{ size: 12 * 1024 * 1024 }],
        candidate: { filename: "UnknownSize.pdf" },
      }),
    ).toEqual({ valid: true });
  });
});

describe("isDriveFileAttached", () => {
  it("matches by ravenDriveFileId or by name and size for a reopened draft without a stored drive id", () => {
    const reopenedDraftAttachment = attachment({
      id: "draft-att-1",
      draftAttachmentId: "draft-att-1",
      filename: "Proposal.pdf",
      size: 4096,
      disposition: "attachment",
      status: "uploaded",
    });

    // Reopened draft match on name + size
    expect(
      isDriveFileAttached([reopenedDraftAttachment], {
        id: "drive-file-1",
        name: "Proposal.pdf",
        size: 4096,
      }),
    ).toBe(true);

    // Same name but different size is not treated as the same file
    expect(
      isDriveFileAttached([reopenedDraftAttachment], {
        id: "drive-file-2",
        name: "Proposal.pdf",
        size: 8192,
      }),
    ).toBe(false);

    // Distinct drive id attached in the same session does not block another file with the same name and size
    const sameSessionAttachment = attachment({
      id: "local-1",
      filename: "Notes.txt",
      size: 100,
      ravenDriveFileId: "drive-a",
      status: "uploaded",
    });
    expect(
      isDriveFileAttached([sameSessionAttachment], {
        id: "drive-b",
        name: "Notes.txt",
        size: 100,
      }),
    ).toBe(false);
    expect(
      isDriveFileAttached([sameSessionAttachment], {
        id: "drive-a",
        name: "Notes.txt",
        size: 100,
      }),
    ).toBe(true);

    // Reopened Outlook draft with stored ravenDriveFileId matches even when
    // Outlook reports a different byte size or Drive omits the item's size.
    const storedRef = toAttachmentReference(
      attachment({
        id: "local-outlook-1",
        draftAttachmentId: "outlook-att-1",
        filename: "Contract.pdf",
        size: 4096,
        ravenDriveFileId: "drive-outlook-1",
        status: "uploaded",
      }),
    );
    const reopenedOutlook = mergeDraftAttachments(
      storedRef.map((ref) => ({ ...ref, status: "uploaded" as const })),
      [
        listed({
          id: "outlook-att-1",
          filename: "Contract.pdf",
          size: 5461,
        }),
      ],
    );
    expect(
      isDriveFileAttached(reopenedOutlook, {
        id: "drive-outlook-1",
        name: "Contract.pdf",
        size: 4096,
      }),
    ).toBe(true);
    expect(
      isDriveFileAttached(reopenedOutlook, {
        id: "drive-outlook-1",
        name: "Contract.pdf",
      }),
    ).toBe(true);
    expect(
      isDriveFileAttached(reopenedOutlook, {
        id: "drive-other-id",
        name: "Contract.pdf",
        size: 5461,
      }),
    ).toBe(false);

    // Failed or inline attachments do not block attaching
    expect(
      isDriveFileAttached(
        [
          attachment({
            filename: "Proposal.pdf",
            size: 4096,
            status: "failed",
          }),
          attachment({
            filename: "Proposal.pdf",
            size: 4096,
            disposition: "inline",
            status: "uploaded",
          }),
        ],
        { id: "drive-file-1", name: "Proposal.pdf", size: 4096 },
      ),
    ).toBe(false);
  });
});
