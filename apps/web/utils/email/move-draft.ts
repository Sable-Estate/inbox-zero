import type { EmailProvider } from "@/utils/email/types";
import { createScopedLogger } from "@/utils/logger";

const logger = createScopedLogger("move-draft");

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
  const files: {
    meta: {
      id: string;
      filename: string;
      mimeType: string;
      size: number;
      disposition: "attachment" | "inline";
      contentId?: string;
    };
    content: Buffer;
  }[] = [];

  // A listing that fails must fail the move: read as "no files", it would lose
  // them when the first draft is deleted.
  const listed = await source.getDraftAttachments(draftId);
  for (const attachment of listed?.attachments ?? []) {
    try {
      const { data } = await source.getAttachment(
        attachment.messageId,
        attachment.providerAttachmentId,
      );
      files.push({
        meta: {
          id: attachment.id,
          filename: attachment.filename,
          mimeType: attachment.mimeType,
          size: attachment.size,
          disposition: attachment.disposition,
          ...(attachment.contentId ? { contentId: attachment.contentId } : {}),
        },
        content: Buffer.from(data, "base64"),
      });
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
    await target.deleteDraft(created.id).catch(() => false);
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
