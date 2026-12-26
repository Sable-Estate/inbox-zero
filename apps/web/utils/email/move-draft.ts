import type { DraftAttachment, EmailProvider } from "@/utils/email/types";
import { createScopedLogger } from "@/utils/logger";
import {
  isInvalidGrantError,
  MicrosoftAuthExpiredError,
  SafeError,
} from "@/utils/error";
import { assertDraftAttachmentLimits } from "@/utils/email/draft-attachment-upload";

const logger = createScopedLogger("move-draft");

export const MISSING_DRAFT_MESSAGE =
  "The draft this letter was written in is gone. Nothing was sent.";

type MovedDraftContent = {
  to: string;
  cc?: string;
  bcc?: string;
  from?: string;
  subject: string;
  messageHtml: string;
  replyHeaders?: { headerMessageId: string; references?: string };
};

type DraftFile = {
  meta: {
    id: string;
    filename: string;
    mimeType: string;
    size: number;
    disposition: "attachment" | "inline";
    contentId?: string;
  };
  content: Buffer;
};

async function readDraftFile(
  source: Pick<EmailProvider, "getAttachment">,
  attachment: DraftAttachment,
): Promise<DraftFile> {
  const { data } = await source.getAttachment(
    attachment.messageId,
    attachment.providerAttachmentId,
  );
  const content = Buffer.from(data, "base64");
  // A file that reads as empty although the draft says it has a size was not
  // really read; sending it would put an empty file on the letter.
  if (!content.length && attachment.size > 0)
    throw new Error("The attachment read as empty");
  return {
    meta: {
      id: attachment.id,
      filename: attachment.filename,
      mimeType: attachment.mimeType,
      // The provider's reported size can include overhead; limits use the bytes.
      size: content.length,
      disposition: attachment.disposition,
      ...(attachment.contentId ? { contentId: attachment.contentId } : {}),
    },
    content,
  };
}

// A missing draft or a file that cannot be read stops the send: the letter
// must not leave without files the person attached.
async function readDraftFiles(
  source: Pick<EmailProvider, "getDraftAttachments" | "getAttachment">,
  draftId: string,
  onProgress?: () => Promise<void>,
) {
  const listed = await source.getDraftAttachments(draftId);
  if (!listed) throw new SafeError(MISSING_DRAFT_MESSAGE);
  const files: DraftFile[] = [];
  for (const attachment of listed.attachments) {
    try {
      files.push(await readDraftFile(source, attachment));
    } catch (error) {
      // An expired sign-in is told as itself, not blamed on the file.
      if (
        error instanceof MicrosoftAuthExpiredError ||
        isInvalidGrantError(error)
      )
        throw error;
      throw new SafeError(
        `Could not read ${attachment.filename}. Nothing was sent.`,
      );
    }
    // Outside the try: a lost lease must reach the caller as itself.
    await onProgress?.();
  }
  if (files.length)
    assertDraftAttachmentLimits(
      files.slice(1).map((file) => ({ size: file.meta.size })),
      files[0].meta.size,
    );
  return files;
}

/**
 * The server's copy step for a letter sent from another mailbox: puts a copy
 * of the home draft, with its files, in the chosen mailbox and leaves the home
 * draft alone. Any failure removes a partial copy and throws, so nothing was
 * sent and the letter can be sent again.
 *
 * `side` says which mailbox failed, so a sign-in problem is blamed on the
 * right one.
 */
export async function copyDraftToMailbox({
  source,
  target,
  draftId,
  content,
  onCreated,
  onProgress,
}: {
  source: Pick<EmailProvider, "getDraftAttachments" | "getAttachment">;
  target: Pick<
    EmailProvider,
    "createDraft" | "addDraftAttachment" | "deleteDraft"
  >;
  draftId: string;
  content: MovedDraftContent;
  /** Called with the copy's id as soon as it exists. */
  onCreated?: (copyId: string) => Promise<void>;
  /** Called after each file and each uploaded part. */
  onProgress?: () => Promise<void>;
}): Promise<string> {
  const files = await readDraftFiles(source, draftId, onProgress).catch(
    (error) => {
      throw new DraftCopyError("source", error);
    },
  );
  let copyId: string | undefined;
  try {
    await onProgress?.();
    const created = await target.createDraft({
      to: content.to,
      cc: content.cc,
      bcc: content.bcc,
      from: content.from,
      subject: content.subject,
      messageHtml: content.messageHtml,
      replyHeaders: content.replyHeaders,
    });
    copyId = created.id;
    await onCreated?.(copyId);
    for (const file of files) {
      await target.addDraftAttachment(
        copyId,
        { ...file.meta, content: file.content },
        { onProgress },
      );
      await onProgress?.();
    }
    return copyId;
  } catch (error) {
    if (copyId) {
      const id = copyId;
      await target
        .deleteDraft(id)
        .catch(() => false)
        .then((deleted) => {
          if (!deleted)
            logger.warn("Could not delete a partial copy", { copyId: id });
        });
    }
    throw new DraftCopyError("target", error);
  }
}

export class DraftCopyError extends Error {
  readonly side: "source" | "target";
  readonly cause: unknown;

  constructor(side: "source" | "target", cause: unknown) {
    super(cause instanceof Error ? cause.message : "Could not copy the draft");
    this.side = side;
    this.cause = cause;
  }
}
