import type { DraftAttachment, EmailProvider } from "@/utils/email/types";
import { createScopedLogger } from "@/utils/logger";
import { SafeError } from "@/utils/error";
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

/**
 * Moves a draft from one mailbox to another. The order keeps one complete
 * draft at every point, and nothing is sent:
 * 1. read the draft's files from the first mailbox (nothing is written);
 * 2. create the draft in the chosen mailbox and put the files on it;
 * 3. delete the draft in the first mailbox, only when every file arrived.
 *
 * A file that cannot be read or put on the new draft is named in the result and
 * the move does not happen: a new draft already made is deleted again and the
 * first draft stays, so there is one draft and no file is lost.
 */
export async function moveDraftToMailbox({
  source,
  target,
  draftId,
  content,
}: {
  source: Pick<
    EmailProvider,
    "getDraftAttachments" | "getAttachment" | "deleteDraft"
  >;
  target: Pick<
    EmailProvider,
    "createDraft" | "addDraftAttachment" | "deleteDraft"
  >;
  draftId: string;
  content: MovedDraftContent;
}): Promise<{
  targetDraftId: string | null;
  failedAttachments: string[];
  sourceDraftDeleted: boolean;
}> {
  const failedAttachments: string[] = [];
  const files: DraftFile[] = [];

  const listed = await source.getDraftAttachments(draftId);
  if (!listed) throw new SafeError(MISSING_DRAFT_MESSAGE);
  for (const attachment of listed.attachments) {
    try {
      files.push(await readDraftFile(source, attachment));
    } catch {
      failedAttachments.push(attachment.filename);
    }
  }

  if (failedAttachments.length)
    return {
      targetDraftId: null,
      failedAttachments,
      sourceDraftDeleted: false,
    };

  const created = await target.createDraft({
    to: content.to,
    cc: content.cc,
    bcc: content.bcc,
    from: content.from,
    subject: content.subject,
    messageHtml: content.messageHtml,
    replyHeaders: content.replyHeaders,
  });

  for (const file of files) {
    try {
      await target.addDraftAttachment(created.id, {
        ...file.meta,
        content: file.content,
      });
    } catch {
      failedAttachments.push(file.meta.filename);
    }
  }

  if (failedAttachments.length) {
    if (!(await target.deleteDraft(created.id).catch(() => false)))
      logger.warn("Could not delete the new draft after a failed move", {
        draftId: created.id,
      });
    return {
      targetDraftId: null,
      failedAttachments,
      sourceDraftDeleted: false,
    };
  }

  // The letter already stands complete in the new mailbox; a delete that
  // throws here must not undo that or be reported as a failed move, or a
  // retry would create a second copy. `deleteDraft`'s own boolean return
  // says whether the first mailbox's draft actually went.
  let sourceDraftDeleted = false;
  try {
    sourceDraftDeleted = await source.deleteDraft(draftId);
  } catch (error) {
    logger.warn("Could not delete the source draft after the move", {
      error,
    });
  }
  return {
    targetDraftId: created.id,
    failedAttachments,
    sourceDraftDeleted,
  };
}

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
) {
  const listed = await source.getDraftAttachments(draftId);
  if (!listed) throw new SafeError(MISSING_DRAFT_MESSAGE);
  const files: DraftFile[] = [];
  for (const attachment of listed.attachments)
    try {
      files.push(await readDraftFile(source, attachment));
    } catch {
      throw new SafeError(
        `Could not read ${attachment.filename}. Nothing was sent.`,
      );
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
  const files = await readDraftFiles(source, draftId).catch((error) => {
    throw new DraftCopyError("source", error);
  });
  let copyId: string | undefined;
  try {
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
