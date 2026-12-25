import {
  EMAIL_ATTACHMENT_LIMITS,
  type EmailAttachmentMetadata,
} from "@inboxzero/email-editor/core";
import type { DraftAttachment } from "@/utils/email/types";
import type { ComposeAttachmentReference } from "@/utils/mail-engine/reply-drafts";

export type ComposeAttachment = EmailAttachmentMetadata & {
  /** Set once the file is on the mailbox draft; it removes the file later. */
  draftAttachmentId?: string;
  /** Set for files attached from Raven Drive so the same file is attached once. */
  ravenDriveFileId?: string;
  /** Download progress percentage (0–99) while fetching from Raven Drive. */
  progress?: number;
  status: "uploading" | "uploaded" | "failed";
  error?: string;
  preview?: { url: string; blob: Blob };
  /**
   * An inline image this composer placed in the editor. Images that came
   * with the draft's original HTML are left alone even when the editor
   * doesn't track them.
   */
  managed?: boolean;
};

/**
 * After a change to the mailbox draft, its list is the truth for files
 * already on it. Known files keep the local id their bytes are stored under;
 * files still uploading, or that failed, stay as they are.
 */
export function mergeDraftAttachments(
  current: ComposeAttachment[],
  listed: DraftAttachment[],
): ComposeAttachment[] {
  const claimed = new Set<ComposeAttachment>();
  const byId = listed.map((item) => {
    const match = current.find(
      (attachment) =>
        !claimed.has(attachment) &&
        (attachment.draftAttachmentId === item.id ||
          (item.contentId && attachment.contentId === item.contentId)),
    );
    if (match) claimed.add(match);
    return match;
  });
  const sameFile = (
    a: Pick<ComposeAttachment, "disposition" | "filename" | "size">,
    b: Pick<ComposeAttachment, "disposition" | "filename" | "size">,
  ) =>
    a.disposition === b.disposition &&
    a.filename === b.filename &&
    a.size === b.size;
  const uploaded = listed.map((item, index): ComposeAttachment => {
    // A draft moved to another mailbox lists its files under new ids, so a file
    // is also recognised by its name and size, but only when exactly one file
    // fits on each side: with twins, which is which can't be told.
    let known = byId[index];
    if (!known) {
      const candidates = current.filter(
        (attachment) =>
          !claimed.has(attachment) &&
          attachment.status === "uploaded" &&
          sameFile(attachment, item),
      );
      const twins = listed.filter(
        (other, otherIndex) => !byId[otherIndex] && sameFile(other, item),
      );
      if (candidates.length === 1 && twins.length === 1) known = candidates[0];
    }
    return {
      id: known?.id ?? item.id,
      filename: item.filename,
      mimeType: item.mimeType,
      size: item.size,
      disposition: item.disposition,
      ...(item.contentId ? { contentId: item.contentId } : {}),
      draftAttachmentId: item.id,
      ...(known?.ravenDriveFileId
        ? { ravenDriveFileId: known.ravenDriveFileId }
        : {}),
      status: "uploaded",
      ...(known?.preview ? { preview: known.preview } : {}),
      ...(known?.managed ? { managed: true } : {}),
    };
  });
  const pending = current.filter(
    (attachment) =>
      attachment.status !== "uploaded" &&
      !uploaded.some((item) => item.id === attachment.id),
  );
  return [...uploaded, ...pending];
}

/**
 * What the local draft keeps of an attachment: a reference to the file on the
 * mailbox draft, never its bytes. Files not on the draft yet aren't kept.
 */
export function toAttachmentReference({
  preview: _preview,
  status,
  error: _error,
  managed: _managed,
  progress: _progress,
  draftAttachmentId,
  ravenDriveFileId,
  ...attachment
}: ComposeAttachment): ComposeAttachmentReference[] {
  return status === "uploaded" && draftAttachmentId
    ? [
        {
          ...attachment,
          draftAttachmentId,
          ...(ravenDriveFileId ? { ravenDriveFileId } : {}),
        },
      ]
    : [];
}

export function toAttachmentMetadata({
  id,
  filename,
  mimeType,
  size,
  disposition,
  contentId,
}: ComposeAttachment): EmailAttachmentMetadata {
  return {
    id,
    filename,
    mimeType,
    size,
    disposition,
    ...(contentId ? { contentId } : {}),
  };
}

// Images this composer placed in the editor go out as cid: references to
// their draft attachments; failed uploads have nothing to reference.
export function getEditorInlineAttachments(attachments: ComposeAttachment[]) {
  return attachments.filter(
    (attachment) =>
      attachment.managed &&
      attachment.disposition === "inline" &&
      attachment.status !== "failed",
  );
}

export type AttachmentLimitIssue =
  | "file_too_large"
  | "too_many_files"
  | "total_too_large"
  | "invalid";

export function checkSingleAttachmentLimits({
  existing,
  candidate,
}: {
  existing: readonly Pick<EmailAttachmentMetadata, "size">[];
  candidate: { filename: string; size?: number };
}): { valid: true } | { valid: false; reason: AttachmentLimitIssue } {
  if (!candidate.filename.trim()) {
    return { valid: false, reason: "invalid" };
  }
  if (candidate.size !== undefined) {
    if (!Number.isSafeInteger(candidate.size) || candidate.size < 0) {
      return { valid: false, reason: "invalid" };
    }
    if (candidate.size > EMAIL_ATTACHMENT_LIMITS.maxFileBytes) {
      return { valid: false, reason: "file_too_large" };
    }
  }
  if (existing.length + 1 > EMAIL_ATTACHMENT_LIMITS.maxFiles) {
    return { valid: false, reason: "too_many_files" };
  }
  if (candidate.size !== undefined) {
    const existingBytes = existing.reduce((sum, item) => sum + item.size, 0);
    if (
      existingBytes + candidate.size >
      EMAIL_ATTACHMENT_LIMITS.maxTotalBytes
    ) {
      return { valid: false, reason: "total_too_large" };
    }
  }
  return { valid: true };
}

export function isDriveFileAttached(
  attachments: readonly ComposeAttachment[],
  item: { id: string; name: string; size?: number },
): boolean {
  return attachments.some((attachment) => {
    if (attachment.status === "failed") return false;
    if (attachment.ravenDriveFileId) {
      return attachment.ravenDriveFileId === item.id;
    }
    return (
      attachment.disposition === "attachment" &&
      typeof item.size === "number" &&
      attachment.filename === item.name &&
      attachment.size === item.size
    );
  });
}
