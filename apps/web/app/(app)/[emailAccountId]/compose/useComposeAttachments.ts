import {
  detectInlineImageMimeType,
  type EmailAttachmentMetadata,
  validateEmailAttachmentMetadata,
} from "@inboxzero/email-editor/core";
import type { EmailEditorHandle } from "@inboxzero/email-editor/web";
import { useLingui } from "@lingui/react/macro";
import {
  type ChangeEvent,
  type RefObject,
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
  type ComposeAttachment,
  mergeDraftAttachments,
  toAttachmentMetadata,
} from "./compose-attachments";
import { enqueueDraftOperation } from "./draft-operation-queue";
import { downloadRavenDriveFile } from "./raven-drive-picker";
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
}: {
  draft: ReturnType<typeof useComposeDraft>;
  emailAccountId: string;
  editorRef: RefObject<EmailEditorHandle | null>;
  isSubmitting: boolean;
  replyingToEmail?: ReplyingToEmail;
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
  const inFlightDriveIdsRef = useRef(new Set<string>());
  const driveFetchControllersRef = useRef(new Set<AbortController>());
  const [isAttachingFromDrive, setIsAttachingFromDrive] = useState(false);

  // After each change the mailbox's list is the truth for files on the draft.
  // This keeps running after the composer closes, so the local draft still
  // records uploads that finish later.
  const reconcileDraftAttachments = (
    listed: DraftAttachment[],
    current = attachmentsRef.current,
  ) => updateAttachments(mergeDraftAttachments(current, listed));

  const uploadComposeAttachment = (file: File, attachment: ComposeAttachment) =>
    enqueueDraftOperation(draftQueueKey, async () => {
      const isAttached = () =>
        attachmentsRef.current.some((item) => item.id === attachment.id);
      if (!isAttached()) return;
      const draftId = await ensureProviderDraft();
      const result = await uploadDraftAttachment({
        emailAccountId,
        draftId,
        file,
        attachment: toAttachmentMetadata(attachment),
      });
      await followDraftMessage(result.messageId);
      if (isAttached()) return result;
      // Removed while uploading: take it back off the draft.
      const removed = await removeDraftAttachment({
        emailAccountId,
        draftId,
        attachmentId: result.attachmentId,
      });
      await followDraftMessage(removed.messageId);
    }).then(
      (result) => {
        if (!result) return;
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
      },
      (error: unknown) => {
        const description = getComposeErrorMessage(
          error,
          i18n,
          t`Could not attach ${attachment.filename}.`,
        );
        toastError({ description });
        updateAttachments(
          attachmentsRef.current.map((item) =>
            item.id === attachment.id
              ? { ...item, status: "failed", error: description }
              : item,
          ),
        );
      },
    );

  const detachAttachment = (attachment: ComposeAttachment) => {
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
    driveFileIds?: WeakMap<File, string>,
  ) => {
    if (isSubmitting) return;
    const attachedDriveIds = new Set(
      attachmentsRef.current
        .filter((item) => item.status !== "failed" && item.ravenDriveFileId)
        .map((item) => item.ravenDriveFileId!),
    );
    const seenDriveIds = new Set<string>();
    const created: { file: File; attachment: ComposeAttachment }[] = [];
    for (const file of files) {
      const ravenDriveFileId = driveFileIds?.get(file);
      if (ravenDriveFileId) {
        if (
          attachedDriveIds.has(ravenDriveFileId) ||
          seenDriveIds.has(ravenDriveFileId)
        ) {
          continue;
        }
        seenDriveIds.add(ravenDriveFileId);
      }
      const attachment: ComposeAttachment = {
        ...createComposeAttachmentMetadata(file, disposition),
        ...(ravenDriveFileId ? { ravenDriveFileId } : {}),
        status: "uploading",
      };
      created.push({ file, attachment });
    }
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
      if (!isMountedRef.current) return;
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

  const attachRavenDriveFiles = async (
    items: RavenDriveFileItem[],
    { onDownloadsComplete }: { onDownloadsComplete?: () => void } = {},
  ) => {
    if (isSubmitting || items.length === 0) return;

    const attachedDriveIds = new Set(
      attachmentsRef.current
        .filter((item) => item.status !== "failed" && item.ravenDriveFileId)
        .map((item) => item.ravenDriveFileId!),
    );
    const seen = new Set<string>();
    const uniqueItems = items.filter((item) => {
      if (
        attachedDriveIds.has(item.id) ||
        inFlightDriveIdsRef.current.has(item.id) ||
        seen.has(item.id)
      ) {
        return false;
      }
      seen.add(item.id);
      return true;
    });

    if (!uniqueItems.length) {
      onDownloadsComplete?.();
      return;
    }

    for (const item of uniqueItems) inFlightDriveIdsRef.current.add(item.id);
    const controller = new AbortController();
    driveFetchControllersRef.current.add(controller);
    setIsAttachingFromDrive(true);

    let fetchedFiles: File[] = [];
    const driveFileIds = new WeakMap<File, string>();
    try {
      const results = await Promise.allSettled(
        uniqueItems.map(async (item) => ({
          item,
          file: await downloadRavenDriveFile({
            emailAccountId,
            item,
            signal: controller.signal,
          }),
        })),
      );

      if (!isMountedRef.current || controller.signal.aborted) return;

      fetchedFiles = [];
      for (let index = 0; index < results.length; index++) {
        const result = results[index]!;
        const item = uniqueItems[index]!;
        if (result.status === "fulfilled") {
          fetchedFiles.push(result.value.file);
          driveFileIds.set(result.value.file, item.id);
        } else {
          toastError({ description: t`Could not attach ${item.name}.` });
        }
      }
    } finally {
      for (const item of uniqueItems)
        inFlightDriveIdsRef.current.delete(item.id);
      driveFetchControllersRef.current.delete(controller);
      if (isMountedRef.current) {
        setIsAttachingFromDrive(inFlightDriveIdsRef.current.size > 0);
      }
    }

    onDownloadsComplete?.();
    if (!fetchedFiles.length) return;
    await addFiles(fetchedFiles, "attachment", driveFileIds);
  };

  useEffect(() => {
    isMountedRef.current = true;

    return () => {
      isMountedRef.current = false;
      for (const controller of driveFetchControllersRef.current) {
        controller.abort();
      }
      driveFetchControllersRef.current.clear();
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
    isAttachingFromDrive,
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
