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
  useLayoutEffect,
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
  attachComposeAttachmentSessionBridge,
  type ComposeAttachmentSession,
  type ComposeAttachmentSessionBridge,
  disposeComposeAttachmentSession,
  getOrCreateComposeAttachmentSession,
  getSessionProviderDraftId,
  isSessionAttachmentPresent,
  mergeSessionAttachments,
  reconcileSessionAttachments,
  registerSessionAttachments,
  removeSessionAttachment,
  restoreSessionAttachment,
  updateSessionAttachment,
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
import { downloadRavenDriveFile, RavenDriveError } from "./raven-drive-picker";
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
  const draftMissing = draft.initialDraftMissing;
  const {
    attachmentsRef,
    draftQueueKey,
    ensureProviderDraft,
    flushDraft,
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
  const { activityRef } = draft.activity;
  const cannotAttach = () =>
    isSubmittingRef.current ||
    isDiscardingRef.current ||
    activityRef.current.status !== "idle";
  const onDriveUnavailableRef = useRef(onDriveUnavailable);
  onDriveUnavailableRef.current = onDriveUnavailable;

  const latestRef = useRef({
    attachmentsRef,
    updateAttachments,
    ensureProviderDraft,
    followDraftMessage,
    providerDraftId,
    flushDraft,
    onDriveUnavailable,
  });
  latestRef.current = {
    attachmentsRef,
    updateAttachments,
    ensureProviderDraft,
    followDraftMessage,
    providerDraftId,
    flushDraft,
    onDriveUnavailable,
  };

  const [bridge] = useState<ComposeAttachmentSessionBridge>(() => ({
    getAttachments: () => latestRef.current.attachmentsRef.current,
    updateAttachments: (next) => latestRef.current.updateAttachments(next),
    ensureProviderDraft: () => latestRef.current.ensureProviderDraft(),
    followDraftMessage: (messageId) =>
      latestRef.current.followDraftMessage(messageId),
    setProviderDraftId: (draftId) => {
      if (!latestRef.current.providerDraftId.current) {
        latestRef.current.providerDraftId.current = draftId;
      }
    },
    flushDraft: () => latestRef.current.flushDraft?.() ?? Promise.resolve(true),
    setSavedToMailbox: () => setSavedToMailbox(true),
    onDriveUnavailable: () => latestRef.current.onDriveUnavailable?.(),
  }));

  useLayoutEffect(() => {
    // A draft deleted elsewhere has no files and no id any more, so whatever
    // an earlier session of it remembers is dropped, not merged back in.
    if (draftMissing) disposeComposeAttachmentSession(draftQueueKey);
    const detach = attachComposeAttachmentSessionBridge(draftQueueKey, bridge);
    if (draftMissing) return detach;
    const merged = mergeSessionAttachments(
      attachmentsRef.current,
      draftQueueKey,
    );
    if (merged !== attachmentsRef.current) {
      updateAttachments(merged);
    }
    const sessionDraftId = getSessionProviderDraftId(draftQueueKey);
    if (sessionDraftId && !providerDraftId.current) {
      providerDraftId.current = sessionDraftId;
      setSavedToMailbox(true);
    }
    return detach;
  }, [
    attachmentsRef,
    bridge,
    draftMissing,
    draftQueueKey,
    providerDraftId,
    updateAttachments,
  ]);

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
    session = getOrCreateComposeAttachmentSession(draftQueueKey, bridge),
  ) =>
    enqueueDraftOperation(draftQueueKey, async () => {
      const isAttached = () =>
        isSessionAttachmentPresent(session, attachment.id);
      if (!isAttached()) return;
      const activeBridge = () => session.bridge ?? bridge;
      try {
        const draftId = await activeBridge().ensureProviderDraft();
        session.providerDraftId = draftId;
        activeBridge().setProviderDraftId(draftId);
        const result = await uploadDraftAttachment({
          emailAccountId,
          draftId,
          file,
          attachment: toAttachmentMetadata(attachment),
        });
        await activeBridge().followDraftMessage(result.messageId);
        if (!isAttached()) {
          // Removed while uploading: take it back off the draft.
          const removed = await removeDraftAttachment({
            emailAccountId,
            draftId,
            attachmentId: result.attachmentId,
          });
          await activeBridge().followDraftMessage(removed.messageId);
          return;
        }
        reconcileSessionAttachments(session, result.attachments, {
          ...attachment,
          status: "uploaded",
          draftAttachmentId: result.attachmentId,
          progress: undefined,
        });
      } catch (error: unknown) {
        if (!isAttached()) return;
        const description = getComposeErrorMessage(
          error,
          i18n,
          t`Could not attach ${attachment.filename}.`,
        );
        toastError({ description });
        updateSessionAttachment(session, attachment.id, (item) => ({
          ...item,
          status: "failed",
          error: description,
          progress: undefined,
        }));
      }
    });

  const detachAttachment = (attachment: ComposeAttachment) => {
    removeSessionAttachment(draftQueueKey, attachment);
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
        const restored = { ...attachment, preview: undefined, managed: false };
        restoreSessionAttachment(draftQueueKey, restored);
        updateAttachments([...attachmentsRef.current, restored]);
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
    if (cannotAttach()) return;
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
      if (!isMountedRef.current || cannotAttach()) return;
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
    const session = getOrCreateComposeAttachmentSession(draftQueueKey, bridge);
    const acceptedAttachments = accepted.map(({ attachment }) => attachment);
    registerSessionAttachments(session, acceptedAttachments);
    updateAttachments([...attachmentsRef.current, ...acceptedAttachments]);
    await Promise.all(
      accepted.map(({ file, attachment }) =>
        uploadComposeAttachment(file, attachment, session),
      ),
    );
  };

  const removeAttachment = (attachment: ComposeAttachment) => {
    if (cannotAttach()) return;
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
        case "stalled":
          return t`${filename} wasn't attached because the download stopped. Try again.`;
        case "failed":
          return t`Could not attach ${filename}.`;
      }
    }
    return t`Could not attach ${filename}.`;
  };

  const attachRavenDriveFiles = async (items: RavenDriveFileItem[]) => {
    if (cannotAttach() || items.length === 0) return;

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
      getOrCreateComposeAttachmentSession(draftQueueKey, bridge);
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

    const pendingAttachments = pending.map(({ attachment }) => attachment);
    const pendingDriveIds = new Set(pending.map(({ item }) => item.id));
    registerSessionAttachments(session, pendingAttachments);
    updateAttachments([
      ...attachmentsRef.current.filter(
        (item) =>
          !(
            item.status === "failed" &&
            item.ravenDriveFileId &&
            pendingDriveIds.has(item.ravenDriveFileId)
          ),
      ),
      ...pendingAttachments,
    ]);

    const isGone = (signal: AbortSignal) => signal.aborted || session.disposed;

    const isStillPresent = (attachmentId: string) =>
      isSessionAttachmentPresent(session, attachmentId);

    const dropPlaceholder = (attachmentId: string) => {
      updateSessionAttachment(session, attachmentId, () => null);
    };

    const markFailed = (attachmentId: string, description: string) => {
      updateSessionAttachment(session, attachmentId, (candidate) => ({
        ...candidate,
        status: "failed",
        error: description,
        progress: undefined,
      }));
    };

    await Promise.allSettled(
      pending.map(({ item, attachment, controller }) =>
        trackDraftOperation(draftQueueKey, async () => {
          let file: File;
          try {
            file = await session.scheduleDriveDownload(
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
                    updateSessionAttachment(
                      session,
                      attachment.id,
                      (candidate) => ({
                        ...candidate,
                        progress: percent,
                      }),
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
              (session.bridge ?? bridge).onDriveUnavailable?.();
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
          const currentAttachments = (
            session.bridge ?? bridge
          ).getAttachments();
          const otherActive = currentAttachments.filter(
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

          updateSessionAttachment(
            session,
            attachment.id,
            () => updatedAttachment,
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
      const previews = [...attachmentsRef.current];
      setTimeout(() => {
        if (!isMountedRef.current)
          for (const attachment of previews) revokePreview(attachment);
      }, 0);
    };
  }, [attachmentsRef]);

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
          contentId: `${id}@ravenelite.local`,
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
