import {
  detectInlineImageMimeType,
  EMAIL_ATTACHMENT_LIMITS,
  type EmailAttachmentMetadata,
  validateEmailAttachmentMetadata,
} from "@inboxzero/email-editor/core";
import type { EmailEditorHandle } from "@inboxzero/email-editor/web";
import { useLingui } from "@lingui/react/macro";
import {
  type ChangeEvent,
  type RefObject,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { toastError } from "@/components/Toast";
import type { RavenDriveFileItem } from "@/app/api/user/raven-drive/files/route";
import type { DraftAttachment } from "@/utils/email/types";
import { randomUuid } from "@/utils/uuid";
import type { ReplyingToEmail } from "./ComposeEmailForm";
import { getComposeErrorMessage } from "./compose-error-messages";
import {
  type ComposeAttachmentSession,
  disposeComposeAttachmentSession,
  getComposeAttachmentSession,
  getOrCreateComposeAttachmentSession,
} from "./compose-attachment-session";
import {
  type AttachmentLimitIssue,
  checkSingleAttachmentLimits,
  type ComposeAttachment,
  isDriveFileAttached,
  mergeDraftAttachments,
  toAttachmentMetadata,
} from "./compose-attachments";
import {
  enqueueDraftOperation,
  trackDraftOperation,
} from "./draft-operation-queue";
import {
  createConcurrencyLimiter,
  downloadRavenDriveFile,
  MAX_CONCURRENT_DRIVE_DOWNLOADS,
  RavenDriveError,
} from "./raven-drive-picker";
import {
  forgetAttachedFiles,
  removeDraftAttachment,
  uploadDraftAttachment,
} from "./upload-draft-attachment";
import type { useComposeDraft } from "./useComposeDraft";

export function useComposeAttachments({
  draft,
  emailAccountId,
  editorRef,
  isSubmitting,
  replyingToEmail,
  onDriveUnavailable,
}: {
  draft: ReturnType<typeof useComposeDraft>;
  emailAccountId: string;
  editorRef: RefObject<EmailEditorHandle | null>;
  isSubmitting: boolean;
  replyingToEmail?: ReplyingToEmail;
  onDriveUnavailable?: () => void;
}) {
  const { t, i18n } = useLingui();
  const {
    attachmentsRef,
    draftQueueKey,
    ensureProviderDraft,
    followDraftMessage,
    providerDraftId,
    updateAttachments,
  } = draft;
  // Set once a reply or forward has put files on a mailbox draft. A forward's
  // draft then holds the forwarded files and lists them with the others.
  const [savedToMailbox, setSavedToMailbox] = useState(
    Boolean(providerDraftId.current),
  );
  const forwardedAttachments = savedToMailbox
    ? []
    : (replyingToEmail?.forwardedAttachments ?? []);
  const isMountedRef = useRef(true);
  const isSubmittingRef = useRef(isSubmitting);
  isSubmittingRef.current = isSubmitting;
  const isDiscardingRef = useRef(Boolean(draft.isDiscarding));
  isDiscardingRef.current = Boolean(draft.isDiscarding);
  const onDriveUnavailableRef = useRef(onDriveUnavailable);
  onDriveUnavailableRef.current = onDriveUnavailable;
  const [scheduleDriveDownload] = useState(() =>
    createConcurrencyLimiter(MAX_CONCURRENT_DRIVE_DOWNLOADS),
  );

  const cancelDriveDownloads = useCallback(() => {
    disposeComposeAttachmentSession(draftQueueKey);
  }, [draftQueueKey]);

  // After each change the mailbox's list is the truth for files on the draft.
  // This keeps running after the composer closes, so the local draft still
  // records uploads that finish later.
  const reconcileDraftAttachments = (
    listed: DraftAttachment[],
    current = attachmentsRef.current,
  ) => updateAttachments(mergeDraftAttachments(current, listed));

  const uploadComposeAttachment = (
    file: File,
    attachment: ComposeAttachment,
    session = getOrCreateComposeAttachmentSession(draftQueueKey),
  ) =>
    enqueueDraftOperation(draftQueueKey, async () => {
      const isAttached = () =>
        !session.disposed &&
        attachmentsRef.current.some((item) => item.id === attachment.id);
      if (!isAttached()) return;
      try {
        const draftId = await ensureProviderDraft();
        const result = await uploadDraftAttachment({
          emailAccountId,
          draftId,
          file,
          attachment: toAttachmentMetadata(attachment),
        });
        await followDraftMessage(result.messageId);
        if (!isAttached()) {
          // Removed while uploading: take it back off the draft.
          const removed = await removeDraftAttachment({
            emailAccountId,
            draftId,
            attachmentId: result.attachmentId,
          });
          await followDraftMessage(removed.messageId);
          return;
        }
        setSavedToMailbox(true);
        reconcileDraftAttachments(
          result.attachments,
          attachmentsRef.current.map((item) =>
            item.id === attachment.id
              ? {
                  ...item,
                  status: "uploaded",
                  draftAttachmentId: result.attachmentId,
                }
              : item,
          ),
        );
      } catch (error: unknown) {
        if (!isAttached()) return;
        const description = getComposeErrorMessage(
          error,
          i18n,
          t`Could not attach ${attachment.filename}.`,
        );
        toastError({ description });
        updateAttachments(
          attachmentsRef.current.map((item) =>
            item.id === attachment.id
              ? {
                  ...item,
                  status: "failed",
                  error: description,
                  progress: undefined,
                }
              : item,
          ),
        );
      }
    });

  const detachAttachment = (attachment: ComposeAttachment) => {
    const session = getComposeAttachmentSession(draftQueueKey);
    const controller = session?.controllers.get(attachment.id);
    if (controller) {
      session?.controllers.delete(attachment.id);
      controller.abort();
    }
    revokePreview(attachment);
    updateAttachments(
      attachmentsRef.current.filter(
        (candidate) => candidate.id !== attachment.id,
      ),
    );
    forgetAttachedFiles(emailAccountId, [attachment.id]);
    const draftId = providerDraftId.current;
    const { draftAttachmentId } = attachment;
    // Uploads still running take the file back off the draft when they end.
    if (attachment.status !== "uploaded" || !draftAttachmentId || !draftId)
      return;
    enqueueDraftOperation(draftQueueKey, () =>
      removeDraftAttachment({
        emailAccountId,
        draftId,
        attachmentId: draftAttachmentId,
      }),
    ).then(
      async (result) => {
        await followDraftMessage(result.messageId);
        reconcileDraftAttachments(result.attachments);
      },
      (error: unknown) => {
        toastError({
          description: getComposeErrorMessage(
            error,
            i18n,
            t`Could not remove ${attachment.filename}.`,
          ),
        });
        updateAttachments([
          ...attachmentsRef.current,
          { ...attachment, preview: undefined, managed: false },
        ]);
      },
    );
  };

  const removeUnusedInlineAttachments = (contentIds: string[]) => {
    const referencedIds = new Set(contentIds);
    for (const attachment of attachmentsRef.current) {
      if (
        attachment.managed &&
        attachment.disposition === "inline" &&
        attachment.contentId &&
        !referencedIds.has(attachment.contentId)
      )
        detachAttachment(attachment);
    }
  };

  const addFiles = async (
    files: File[],
    disposition: ComposeAttachment["disposition"],
  ) => {
    if (isSubmittingRef.current || isDiscardingRef.current) return;
    const created: { file: File; attachment: ComposeAttachment }[] = files.map(
      (file) => ({
        file,
        attachment: {
          ...createComposeAttachmentMetadata(file, disposition),
          status: "uploading",
        },
      }),
    );
    if (!created.length) return;
    const validation = validateEmailAttachmentMetadata([
      ...attachmentsRef.current.filter((item) => item.status !== "failed"),
      ...created.map(({ attachment }) => attachment),
    ]);
    if (!validation.valid) {
      toastError({ description: validation.error });
      return;
    }
    if (disposition === "inline") {
      for (const { file } of created) {
        if (!(await isInlineImageContent(file))) {
          toastError({
            description: t`Inline image content does not match its file type.`,
          });
          return;
        }
      }
      if (
        !isMountedRef.current ||
        isSubmittingRef.current ||
        isDiscardingRef.current
      ) {
        return;
      }
    }

    const accepted = created.filter(({ file, attachment }) => {
      if (disposition !== "inline" || !attachment.contentId) return true;
      const previewUrl = URL.createObjectURL(file);
      attachment.preview = { url: previewUrl, blob: file };
      attachment.managed = true;
      const inserted = editorRef.current?.insertInlineImage({
        alt: attachment.filename,
        contentId: attachment.contentId,
        previewUrl,
      });
      if (inserted) return true;
      revokePreview(attachment);
      return false;
    });
    if (accepted.length !== created.length) {
      toastError({
        description: t`One of the inline images could not be inserted.`,
      });
    }
    if (!accepted.length) return;
    updateAttachments([
      ...attachmentsRef.current,
      ...accepted.map(({ attachment }) => attachment),
    ]);
    await Promise.all(
      accepted.map(({ file, attachment }) =>
        uploadComposeAttachment(file, attachment),
      ),
    );
  };

  const removeAttachment = (attachment: ComposeAttachment) => {
    // Detached first, so the editor change this causes finds nothing to remove.
    detachAttachment(attachment);
    if (attachment.contentId && attachment.managed) {
      editorRef.current?.removeInlineImage(attachment.contentId);
    }
  };

  const handleFileInput =
    (disposition: ComposeAttachment["disposition"]) =>
    (event: ChangeEvent<HTMLInputElement>) => {
      const files = Array.from(event.target.files ?? []);
      event.target.value = "";
      if (files.length) {
        addFiles(files, disposition).catch(() =>
          toastError({ description: t`One of the files could not be read.` }),
        );
      }
    };

  const formatAttachmentLimitError = (
    filename: string,
    reason: AttachmentLimitIssue,
  ) => {
    switch (reason) {
      case "file_too_large":
        return t`${filename} is larger than 18 MB and wasn't attached.`;
      case "too_many_files":
        return t`${filename} wasn't attached because you can attach at most ${EMAIL_ATTACHMENT_LIMITS.maxFiles} files.`;
      case "total_too_large":
        return t`${filename} wasn't attached because attachments must total 18 MB or less.`;
      case "invalid":
        return t`Could not attach ${filename}.`;
    }
  };

  const formatDriveDownloadError = (filename: string, error: unknown) => {
    if (error instanceof RavenDriveError) {
      switch (error.code) {
        case "too_large":
          return error.status === 413
            ? t`${filename} is too large and wasn't attached.`
            : t`${filename} is larger than 18 MB and wasn't attached.`;
        case "unavailable":
          return t`${filename} wasn't attached because Raven Drive is not available.`;
        case "not_found":
          return t`${filename} wasn't attached because the file is no longer in Raven Drive.`;
        case "failed":
          return t`Could not attach ${filename}.`;
      }
    }
    return t`Could not attach ${filename}.`;
  };

  const attachRavenDriveFiles = async (items: RavenDriveFileItem[]) => {
    if (
      isSubmittingRef.current ||
      isDiscardingRef.current ||
      items.length === 0
    ) {
      return;
    }

    const seen = new Set<string>();
    const uniqueItems = items.filter((item) => {
      if (
        isDriveFileAttached(attachmentsRef.current, item) ||
        seen.has(item.id)
      ) {
        return false;
      }
      seen.add(item.id);
      return true;
    });

    if (!uniqueItems.length) return;

    const session: ComposeAttachmentSession =
      getOrCreateComposeAttachmentSession(draftQueueKey);
    const planned: Pick<EmailAttachmentMetadata, "size">[] =
      attachmentsRef.current.filter((item) => item.status !== "failed");
    const pending: {
      item: RavenDriveFileItem;
      attachment: ComposeAttachment;
      controller: AbortController;
    }[] = [];

    for (const item of uniqueItems) {
      const preCheck = checkSingleAttachmentLimits({
        existing: planned,
        candidate: { filename: item.name, size: item.size },
      });
      if (!preCheck.valid) {
        toastError({
          description: formatAttachmentLimitError(item.name, preCheck.reason),
        });
        continue;
      }
      const attachment: ComposeAttachment = {
        id: randomUuid(),
        filename: item.name,
        mimeType: "application/octet-stream",
        size: item.size ?? 0,
        disposition: "attachment",
        ravenDriveFileId: item.id,
        status: "uploading",
      };
      const controller = new AbortController();
      session.controllers.set(attachment.id, controller);
      planned.push(attachment);
      pending.push({ item, attachment, controller });
    }

    if (!pending.length) return;

    const pendingDriveIds = new Set(pending.map(({ item }) => item.id));
    updateAttachments([
      ...attachmentsRef.current.filter(
        (item) =>
          !(
            item.status === "failed" &&
            item.ravenDriveFileId &&
            pendingDriveIds.has(item.ravenDriveFileId)
          ),
      ),
      ...pending.map(({ attachment }) => attachment),
    ]);

    const isGone = (signal: AbortSignal) =>
      !isMountedRef.current || signal.aborted || session.disposed;

    const isStillPresent = (attachmentId: string) =>
      attachmentsRef.current.some((item) => item.id === attachmentId);

    const dropPlaceholder = (attachmentId: string) => {
      if (!isStillPresent(attachmentId)) return;
      updateAttachments(
        attachmentsRef.current.filter((item) => item.id !== attachmentId),
      );
    };

    const markFailed = (attachmentId: string, description: string) => {
      if (!isStillPresent(attachmentId)) return;
      updateAttachments(
        attachmentsRef.current.map((candidate) =>
          candidate.id === attachmentId
            ? {
                ...candidate,
                status: "failed",
                error: description,
                progress: undefined,
              }
            : candidate,
        ),
      );
    };

    await Promise.allSettled(
      pending.map(({ item, attachment, controller }) =>
        trackDraftOperation(draftQueueKey, async () => {
          let file: File;
          try {
            file = await scheduleDriveDownload(
              () =>
                downloadRavenDriveFile({
                  emailAccountId,
                  item,
                  signal: controller.signal,
                  maxBytes: EMAIL_ATTACHMENT_LIMITS.maxFileBytes,
                  onProgress: (percent) => {
                    if (
                      isGone(controller.signal) ||
                      !isStillPresent(attachment.id)
                    ) {
                      return;
                    }
                    updateAttachments(
                      attachmentsRef.current.map((candidate) =>
                        candidate.id === attachment.id
                          ? { ...candidate, progress: percent }
                          : candidate,
                      ),
                    );
                  },
                }),
              controller.signal,
            );
          } catch (error) {
            session.controllers.delete(attachment.id);
            if (isGone(controller.signal) || !isStillPresent(attachment.id)) {
              dropPlaceholder(attachment.id);
              return;
            }
            if (
              error instanceof RavenDriveError &&
              error.code === "unavailable"
            ) {
              onDriveUnavailableRef.current?.();
            }
            const description = formatDriveDownloadError(item.name, error);
            markFailed(attachment.id, description);
            toastError({ description });
            return;
          }

          session.controllers.delete(attachment.id);
          if (isGone(controller.signal) || !isStillPresent(attachment.id)) {
            dropPlaceholder(attachment.id);
            return;
          }

          const updatedAttachment: ComposeAttachment = {
            ...attachment,
            mimeType: file.type || "application/octet-stream",
            size: file.size,
            progress: undefined,
          };
          const otherActive = attachmentsRef.current.filter(
            (candidate) =>
              candidate.status !== "failed" && candidate.id !== attachment.id,
          );
          const postCheck = checkSingleAttachmentLimits({
            existing: otherActive,
            candidate: {
              filename: updatedAttachment.filename,
              size: file.size,
            },
          });
          if (!postCheck.valid) {
            const description = formatAttachmentLimitError(
              item.name,
              postCheck.reason,
            );
            markFailed(attachment.id, description);
            toastError({ description });
            return;
          }

          updateAttachments(
            attachmentsRef.current.map((candidate) =>
              candidate.id === attachment.id ? updatedAttachment : candidate,
            ),
          );
          await uploadComposeAttachment(file, updatedAttachment, session);
        }),
      ),
    );
  };

  useEffect(() => {
    isMountedRef.current = true;

    return () => {
      isMountedRef.current = false;
      cancelDriveDownloads();
      const previews = [...attachmentsRef.current];
      setTimeout(() => {
        if (!isMountedRef.current)
          for (const attachment of previews) revokePreview(attachment);
      }, 0);
    };
  }, [attachmentsRef, cancelDriveDownloads]);

  return {
    forwardedAttachments,
    addFiles,
    attachRavenDriveFiles,
    cancelDriveDownloads,
    removeAttachment,
    removeUnusedInlineAttachments,
    handleFileInput,
  };
}

function createComposeAttachmentMetadata(
  file: File,
  disposition: ComposeAttachment["disposition"],
): EmailAttachmentMetadata {
  const id = randomUuid();
  return {
    id,
    filename: file.name,
    mimeType: file.type || "application/octet-stream",
    size: file.size,
    disposition,
    ...(disposition === "inline"
      ? {
          contentId: `${id}@inboxzero.local`,
        }
      : {}),
  };
}

async function isInlineImageContent(file: File) {
  const header = new Uint8Array(await file.slice(0, 12).arrayBuffer());
  let binary = "";
  for (const byte of header) binary += String.fromCharCode(byte);
  return detectInlineImageMimeType(btoa(binary)) === file.type;
}

function revokePreview(attachment: ComposeAttachment) {
  if (attachment.preview) URL.revokeObjectURL(attachment.preview.url);
}
