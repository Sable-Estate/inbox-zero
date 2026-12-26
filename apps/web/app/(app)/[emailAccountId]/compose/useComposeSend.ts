import type { EmailEditorHandle } from "@inboxzero/email-editor/web";
import { msg } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import type { MailClient } from "@inboxzero/mail-core/engine";
import { type RefObject, useCallback, useRef, useState } from "react";
import type { SubmitHandler } from "react-hook-form";
import { useSWRConfig } from "swr";
import type { ScopedMutator } from "swr";
import type { ScheduledEmailsResponse } from "@/app/api/user/scheduled-emails/route";
import {
  threadScheduledEmailsKey,
  UNCONFIRMED_SCHEDULED_EMAIL_PREFIX,
} from "@/components/email-list/ThreadDeliveryStatus";
import { toastError, toastInfo, toastSuccess } from "@/components/Toast";
import { useDisplayedEmail } from "@/hooks/useDisplayedEmail";
import {
  hideSendingDraftMessages,
  upcomingScheduledEmailsKey,
} from "@/hooks/useHiddenDraftMessageIds";
import { useAccount } from "@/providers/EmailAccountProvider";
import { scheduleEmailAction } from "@/utils/actions/scheduled-email";
import { publishOutgoingInlineImages } from "@/utils/email/outgoing-inline-images";
import { getActionErrorMessage } from "@/utils/error";
import {
  createReplyDraftWriter,
  getDraftSessionMessageIds,
  getReplyDraft,
  type ReplyDraftIdentity,
} from "@/utils/mail-engine/reply-drafts";
import type { GetEmailAccountsResponse } from "@/app/api/user/email-accounts/route";
import {
  type SendEmailBody,
  validateSendEmailPayloadSize,
} from "@/utils/types/mail";
import type { ComposeFormValues, ReplyingToEmail } from "./ComposeEmailForm";
import { toAttachmentReference } from "./compose-attachments";
import { buildComposeMessageHtml } from "./compose-message-html";
import {
  type ComposeRecipientField,
  resolveComposeRecipientFields,
} from "./compose-recipients";
import { parseDeliveryTimes } from "./delivery-times";
import {
  hasPendingDraftOperations,
  waitForDraftOperations,
} from "./draft-operation-queue";
import type { createInitialComposeContent } from "./initial-compose-content";
import {
  queueReaderEmail,
  READER_EMAIL_SETTLEMENT_TIMEOUT_MS,
  waitForQueuedSendToEnd,
  waitForReaderEmailSettlement,
} from "./queued-reply";
import {
  markThreadAnswered,
  unmarkThreadAnswered,
} from "@/store/answered-threads";
import { getReplyToEmailPayload } from "./reply-to-email-payload";
import { resolveSendDraftId } from "./send-draft-reference";
import { getComposeErrorMessage } from "./compose-error-messages";
import {
  getEditableText,
  getSendWarnings,
  type SendWarning,
} from "./send-warnings";
import { UNDO_SEND_DELAY_MS } from "@/utils/scheduled-email/undo-window";
import { getReaderRowIds } from "./reader-row-ids";
import { beginUndoSend, finishUndoSendToast } from "./undo-send";
import type { useComposeDraft } from "./useComposeDraft";

export function useComposeSend({
  draft,
  initialComposer,
  emailAccountId: selectedEmailAccountId,
  fromAccounts,
  client,
  editorRef,
  formRef,
  sendAndMarkDoneButtonRef,
  pendingRecipientsRef,
  focusIncompleteRecipientFieldRef,
  forwardedAttachmentCount,
  filesUnavailable,
  sendAt,
  remindAt,
  setSubmissionError,
  isInlineReply,
  canScheduleDelivery,
  replyingToEmail,
  draftKeyMessageId,
  providerDraftMessageId,
  localDraftIdentity,
  refetch,
  onSuccess,
  onMarkDone,
  onDeliveryStart,
  onSubmitting,
  onClose,
  onRestore,
}: {
  draft: ReturnType<typeof useComposeDraft>;
  initialComposer: ReturnType<typeof createInitialComposeContent>;
  /** The mailbox that holds the letter. */
  emailAccountId: string;
  /** The mailboxes a reply may be sent from. */
  fromAccounts?: GetEmailAccountsResponse["emailAccounts"];
  client: MailClient | null;
  editorRef: RefObject<EmailEditorHandle | null>;
  formRef: RefObject<HTMLFormElement | null>;
  sendAndMarkDoneButtonRef: RefObject<HTMLButtonElement | null>;
  pendingRecipientsRef: RefObject<Record<ComposeRecipientField, string>>;
  focusIncompleteRecipientFieldRef: RefObject<
    (field: ComposeRecipientField) => void
  >;
  forwardedAttachmentCount: number;
  /** The files of the draft could not be listed, so a send could leave some out. */
  filesUnavailable: boolean;
  sendAt: string;
  remindAt: string;
  setSubmissionError: (error: string) => void;
  isInlineReply: boolean;
  canScheduleDelivery: boolean;
  replyingToEmail?: ReplyingToEmail;
  draftKeyMessageId?: string;
  providerDraftMessageId?: string;
  localDraftIdentity?: ReplyDraftIdentity;
  refetch?: () => void;
  onSuccess?: (messageId: string, threadId: string) => void;
  onMarkDone?: () => void;
  /** Called once send validation passes and delivery starts. */
  onDeliveryStart?: () => void;
  onSubmitting?: (operationId: string) => () => void;
  /** Given the send's operation id when the email was queued to the outbox. */
  onClose?: (queuedOperationId?: string) => void;
  onRestore?: (emailAccountId: string) => void;
}) {
  const { t, i18n } = useLingui();
  const { emailAccountId } = useAccount();
  const { showEmail } = useDisplayedEmail();
  const { mutate } = useSWRConfig();
  const {
    requestId,
    renewRequest,
    deliveryPath,
    providerDraftId,
    draftQueueKey,
    attachmentsRef,
    captureDraft,
    flushDraft,
    clearLocalDraft,
    stopProviderAutosave,
    resumeProviderAutosave,
    forgetAttachedComposeFiles,
  } = draft;
  const { draft: initialDraft, preservedBlocks } = initialComposer;
  const isNewCompose = !replyingToEmail && !providerDraftMessageId;
  const [sendWarnings, setSendWarnings] = useState<SendWarning[]>([]);
  const runningSubmit = useRef<Promise<void>>(undefined);
  const skipSendWarningsRef = useRef(false);
  const warnedSubmitterRef = useRef<HTMLElement | null>(null);

  // An inline reply is already on screen, the side panel only reads the
  // current account's mail, and a send without a stored copy has nothing to show.
  const getViewSentEmail = useCallback(
    (messageId: string, threadId: string) =>
      isInlineReply || selectedEmailAccountId !== emailAccountId || !messageId
        ? null
        : () => showEmail({ threadId, messageId }),
    [emailAccountId, isInlineReply, selectedEmailAccountId, showEmail],
  );

  const submit: SubmitHandler<ComposeFormValues, Promise<void>> = useCallback(
    async (data, event) => {
      const submitter = (event?.nativeEvent as SubmitEvent | undefined)
        ?.submitter;
      const markDoneAfterSend = submitter === sendAndMarkDoneButtonRef.current;
      const skipSendWarnings = skipSendWarningsRef.current;
      skipSendWarningsRef.current = false;
      if (filesUnavailable) {
        toastError({
          description: t`Couldn't load the files. Try again before sending.`,
        });
        return;
      }
      const recipients = resolveComposeRecipientFields({
        selectedRecipients: {
          to: data.to,
          cc: data.cc,
          bcc: data.bcc,
        },
        pendingRecipients: pendingRecipientsRef.current,
      });
      if (recipients.incompleteField === "to") {
        toastError({ description: t`Finish or remove the address in To.` });
        focusIncompleteRecipientFieldRef.current?.("to");
        return;
      }
      if (recipients.incompleteField === "cc") {
        toastError({ description: t`Finish or remove the address in Cc.` });
        focusIncompleteRecipientFieldRef.current?.("cc");
        return;
      }
      if (recipients.incompleteField === "bcc") {
        toastError({ description: t`Finish or remove the address in Bcc.` });
        focusIncompleteRecipientFieldRef.current?.("bcc");
        return;
      }
      if (!recipients.to) {
        toastError({
          description: t`Enter a valid recipient email address.`,
        });
        return;
      }

      const sendFromAccount = data.sendFrom
        ? fromAccounts?.find(
            (account) => account.id === data.sendFrom?.emailAccountId,
          )
        : undefined;
      if (data.sendFrom && !sendFromAccount) {
        toastError({
          description: t`The mailbox you chose to send from is no longer linked. Choose another From.`,
        });
        return;
      }
      if (sendFromAccount?.account.disconnectedAt) {
        const address = sendFromAccount.email;
        toastError({
          description: t`Sign in to ${address} again to send from it.`,
        });
        return;
      }
      const sentFromAddress = sendFromAccount?.email;
      // The letter may be in the Sent folder of the mailbox it left from.
      const showMaybeSent = () => {
        if (!sendFromAccount) {
          toastError({
            description: t`This reply may have been sent. Check Sent before retrying.`,
          });
          return;
        }
        const sentUrl = `/${sendFromAccount.id}/mail?type=sent`;
        const address = sendFromAccount.email;
        toastInfo({
          title: t`This reply may have been sent.`,
          description: t`Check Sent in ${address} before retrying.`,
          action: {
            label: t`Check Sent`,
            onClick: () => window.location.assign(sentUrl),
          },
        });
      };

      // Files go to the mailbox draft as they are attached, so a send waits
      // for them and never carries their bytes itself.
      if (attachmentsRef.current.length)
        await waitForDraftOperations(draftQueueKey);
      const failedAttachment = attachmentsRef.current.find(
        (attachment) => attachment.status !== "uploaded",
      );
      if (failedAttachment) {
        toastError({
          description: t`${failedAttachment.filename} isn't attached. Remove it or attach it again before sending.`,
        });
        return;
      }

      const editorValue = editorRef.current?.getValue() ?? {
        editableHtml: initialDraft.editableHtml,
        inlineContentIds: [],
        mode: initialDraft.mode,
        preservedBlockIds: preservedBlocks.map((block) => block.id),
      };
      const { editableHtml, messageHtml } = buildComposeMessageHtml({
        draft: {
          ...initialDraft,
          editableHtml: editorValue.editableHtml,
          mode: editorValue.mode,
        },
        preservedBlockIds: editorValue.preservedBlockIds,
        attachments: attachmentsRef.current,
      });
      const enrichedData: SendEmailBody = {
        ...data,
        subject: data.subject ?? "",
        ...recipients,
        replyToEmail: getReplyToEmailPayload(data.replyToEmail),
        messageHtml,
      };
      const payloadValidation = validateSendEmailPayloadSize(enrichedData);
      if (!payloadValidation.valid) {
        toastError({ description: payloadValidation.error });
        return;
      }

      const deliveryTimes = parseDeliveryTimes(sendAt, remindAt);
      if (!deliveryTimes.valid) {
        setSubmissionError(i18n._(deliveryTimes.error));
        return;
      }

      if (!skipSendWarnings) {
        const warnings = getSendWarnings({
          text: getEditableText(editableHtml),
          hasAttachments:
            attachmentsRef.current.length > 0 || forwardedAttachmentCount > 0,
          subject: enrichedData.subject,
        });
        if (warnings.length) {
          warnedSubmitterRef.current = submitter ?? null;
          setSendWarnings(warnings);
          return;
        }
      }
      setSubmissionError("");
      // Read once: whether to wait for the draft and whether to hold for undo
      // must agree.
      const online = navigator.onLine;
      // A draft save already on its way to the mailbox would hold Send for a
      // round trip. Instead the send carries its own content, and once it is
      // delivered the server removes the session's draft, even one that save
      // creates afterwards. Sending through the draft would let the late save
      // overwrite the final text (specs/compose-send.qnt).
      const replacesSavingDraft =
        hasPendingDraftOperations(draftQueueKey) &&
        attachmentsRef.current.length === 0 &&
        !providerDraftMessageId &&
        Boolean(localDraftIdentity) &&
        online &&
        !sendAt &&
        !remindAt &&
        deliveryPath.current !== "scheduled";
      onDeliveryStart?.();
      const draftSaveSettled = stopProviderAutosave().then(() =>
        waitForDraftOperations(draftQueueKey),
      );
      // Scheduling is confirmed by the server, so the composer closes and the
      // thread shows it being scheduled at once; a refusal reopens it.
      const schedulesAtOnce =
        Boolean(deliveryTimes.sendAt) &&
        (isInlineReply
          ? deliveryPath.current !== "outbox"
          : canScheduleDelivery);
      // The thread belongs to the mailbox that received the email.
      const scheduledThreadId = enrichedData.replyToEmail?.threadId
        ? (replyingToEmail?.threadId ?? null)
        : null;
      let withdrawSchedule = () => {};
      let sessionDraftIds: string[] = [];
      if (schedulesAtOnce) {
        // The reply's mailbox draft would otherwise show in the thread until
        // the server confirms; the ids are read from this device.
        sessionDraftIds = providerDraftMessageId
          ? getDraftSessionMessageIds(
              selectedEmailAccountId,
              providerDraftMessageId,
            )
          : localDraftIdentity
            ? ((await getReplyDraft(localDraftIdentity))?.content
                ?.providerDraftMessageIds ?? [])
            : [];
        const showSessionDrafts = hideSendingDraftMessages(
          selectedEmailAccountId,
          sessionDraftIds,
        );
        const withdrawRow = showScheduledEmail(
          mutate,
          selectedEmailAccountId,
          scheduledThreadId,
          {
            id: `${UNCONFIRMED_SCHEDULED_EMAIL_PREFIX}${requestId}`,
            sendAt: deliveryTimes.sendAt,
            remindAt: deliveryTimes.remindAt,
          },
        );
        withdrawSchedule = () => {
          withdrawRow();
          showSessionDrafts();
        };
        if (!scheduledThreadId)
          toastSuccess({ description: t`Email scheduled.` });
        onClose?.();
      }
      const failSchedule = (description: string) => {
        withdrawSchedule();
        setSubmissionError(description);
        if (!schedulesAtOnce) return;
        toastError({ description });
        onRestore?.(selectedEmailAccountId);
      };
      if (!replacesSavingDraft) await draftSaveSettled;
      let deliveryAccepted = false;
      try {
        // Autosave can replace a draft's message ID; its provider draft ID survives.
        if (replacesSavingDraft)
          enrichedData.replacesDraftOfSession = requestId;
        else {
          const resolved = await resolveSendDraftId(
            providerDraftId.current,
            localDraftIdentity,
          );
          enrichedData.providerDraftId = resolved.draftId;
          if (resolved.replacesUnconfirmedDraft)
            enrichedData.replacesDraftOfSession = requestId;
        }
        // The mailbox draft is what carries the files to the recipient.
        if (attachmentsRef.current.length && !enrichedData.providerDraftId) {
          const description = t`Could not find this draft in your mailbox to send its attachments. Reopen it and try again.`;
          if (schedulesAtOnce) failSchedule(description);
          else toastError({ description });
          return;
        }
        if (isInlineReply) {
          if (deliveryPath.current === "outbox" && (sendAt || remindAt)) {
            setSubmissionError(
              t`This reply was already submitted to the outbox. Check its delivery status before scheduling a new reply.`,
            );
            return;
          }
          deliveryPath.current ??= sendAt || remindAt ? "scheduled" : "outbox";
        }
        captureDraft();
        await flushDraft();
        const draftMessageIds = providerDraftMessageId
          ? getDraftSessionMessageIds(
              selectedEmailAccountId,
              providerDraftMessageId,
            )
          : localDraftIdentity
            ? ((await getReplyDraft(localDraftIdentity))?.content
                ?.providerDraftMessageIds ?? [])
            : [];
        const isScheduled = isInlineReply
          ? deliveryPath.current === "scheduled"
          : canScheduleDelivery && Boolean(sendAt || remindAt);
        if (schedulesAtOnce) {
          // A save that finished meanwhile may have added a draft message.
          const showLaterDrafts = hideSendingDraftMessages(
            selectedEmailAccountId,
            draftMessageIds.filter((id) => !sessionDraftIds.includes(id)),
          );
          const withdrawEarlier = withdrawSchedule;
          withdrawSchedule = () => {
            withdrawEarlier();
            showLaterDrafts();
          };
        }
        if (isScheduled) {
          const result = await scheduleEmailAction(selectedEmailAccountId, {
            clientMutationId: requestId,
            threadId: scheduledThreadId,
            messageIds: draftKeyMessageId ? [draftKeyMessageId] : [],
            email: enrichedData,
            draftMessageIds: draftMessageIds.slice(-50),
            sendAt: deliveryTimes.sendAt,
            remindAt: deliveryTimes.remindAt,
          });
          if (!result?.data) {
            failSchedule(
              getActionErrorMessage(result ?? {}, {
                prefix: scheduledThreadId
                  ? t`Could not schedule this reply`
                  : t`Could not schedule this email`,
              }),
            );
            return;
          }
          deliveryAccepted = true;
          forgetAttachedComposeFiles();
          try {
            await clearLocalDraft();
          } catch {
            toastError({
              description: t`Reply scheduled, but its local draft copy could not be cleared.`,
            });
          }
          if (markDoneAfterSend) onMarkDone?.();
          if (scheduledThreadId)
            markThreadAnswered(selectedEmailAccountId, scheduledThreadId, {
              scheduledEmailId: result.data.id,
            });
          // The Scheduled view stops polling once nothing is pending, so it
          // needs the new send pushed to it rather than waiting for a refresh.
          // The email is already scheduled by now, so a refresh that fails must
          // not reach the catch below and report the send itself as failed.
          await refreshScheduledEmails(
            mutate,
            selectedEmailAccountId,
            scheduledThreadId,
          );
          if (!schedulesAtOnce) {
            if (!scheduledThreadId)
              toastSuccess({ description: t`Email scheduled.` });
            onClose?.();
          }
          refetch?.();
          return;
        }
        const { threadId: readerThreadId, messageIds: readerMessageIds } =
          getReaderRowIds({
            isInlineReply,
            isNewCompose,
            replyThreadId: replyingToEmail?.threadId,
            replyMessageId: replyingToEmail?.messageId,
            draftKeyMessageId,
            localThreadId: localDraftIdentity?.threadId,
            localMessageId: localDraftIdentity?.messageId,
            requestId,
          });
        if (!client) {
          setSubmissionError(
            t`Mail is still starting. Try sending again in a moment.`,
          );
          toastError({
            description: t`Mail is still starting. Try sending again in a moment.`,
          });
          return;
        }
        let outcome: Awaited<ReturnType<typeof queueReaderEmail>>;
        let showSentDrafts = () => {};
        let showSavedDraft = () => {};
        let draftShownAgain = false;
        const showDraftAgain = () => {
          draftShownAgain = true;
          showSentDrafts();
          showSavedDraft();
        };
        try {
          const attachments = attachmentsRef.current;
          outcome = await queueReaderEmail({
            client,
            email: enrichedData,
            mutationId: requestId,
            emailAccountId: selectedEmailAccountId,
            holdForUndo: online,
            messageIds: readerMessageIds,
            providerDraftMessageIds: draftMessageIds,
            attachments: attachments.flatMap(toAttachmentReference),
            online,
            threadId: readerThreadId,
            onSubmitting: (operationId) => {
              publishOutgoingInlineImages(
                selectedEmailAccountId,
                operationId,
                attachments,
              );
              return onSubmitting?.(operationId) ?? (() => {});
            },
            onQueued: async (operationId) => {
              deliveryAccepted = true;
              showSentDrafts = hideSendingDraftMessages(
                selectedEmailAccountId,
                draftMessageIds,
              );
              if (replacesSavingDraft && localDraftIdentity) {
                // The save may give the draft a message the send has not seen.
                draftSaveSettled
                  .then(() => getReplyDraft(localDraftIdentity))
                  .then((saved) => {
                    // An undo before the save landed already handed it back.
                    if (draftShownAgain) return;
                    showSavedDraft = hideSendingDraftMessages(
                      selectedEmailAccountId,
                      (saved?.content?.providerDraftMessageIds ?? []).filter(
                        (id) => !draftMessageIds.includes(id),
                      ),
                    );
                  })
                  .catch(() => {});
              }
              if (replyingToEmail?.threadId?.trim()) {
                mutate([
                  "thread-deliveries",
                  selectedEmailAccountId,
                  readerThreadId,
                ]).catch(() => {});
              }
              onClose?.(operationId);
            },
          });
        } catch (error) {
          // biome-ignore lint/suspicious/noConsole: send failures stay visible in the browser console
          console.error(error);
          const description = getComposeErrorMessage(
            error,
            i18n,
            t`Could not confirm this reply was queued. Check the thread delivery status before retrying.`,
          );
          showDraftAgain();
          setSubmissionError(description);
          toastError({ description });
          return;
        }
        // A failed letter that was to leave from another mailbox stays here
        // with its text, files and From, and is sent again as a new request.
        const keepForRetry = async () => {
          const next = renewRequest();
          if (!localDraftIdentity) return;
          try {
            const saved = await getReplyDraft(localDraftIdentity);
            if (!saved?.content) return;
            await createReplyDraftWriter(
              localDraftIdentity,
              saved.revision,
            ).save({
              ...saved.content,
              requestId: next,
              deliveryPath: undefined,
            });
          } catch {
            toastError({
              description: t`Reply could not be kept on this device. Copy your text before closing it.`,
            });
          }
        };
        const discardLocalDraft = async (status?: string) => {
          if (status === "failed" && enrichedData.sendFrom)
            return keepForRetry();
          forgetAttachedComposeFiles();
          try {
            await clearLocalDraft();
          } catch {
            toastError({
              description: isInlineReply
                ? t`Reply queued, but its local draft copy could not be cleared.`
                : t`Email queued, but its local draft copy could not be cleared.`,
            });
          }
        };
        if (outcome.status === "held") {
          beginUndoSend({
            i18n,
            client,
            operationId: outcome.mutationId,
            emailAccountId: selectedEmailAccountId,
            holdUntil: outcome.holdUntil,
            restoreComposer: () => onRestore?.(selectedEmailAccountId),
            sentFrom: sentFromAddress,
          });
          waitForReaderEmailSettlement({
            client,
            accountId: selectedEmailAccountId,
            mutationId: outcome.mutationId,
            settlementTimeoutMs:
              UNDO_SEND_DELAY_MS + READER_EMAIL_SETTLEMENT_TIMEOUT_MS,
            threadId: outcome.threadId,
          })
            .then(async (settled) => {
              finishUndoSendToast(
                outcome.mutationId,
                settled.status === "sent"
                  ? {
                      sent: true,
                      onView: sentFromAddress
                        ? null
                        : getViewSentEmail(settled.messageId, settled.threadId),
                      sentFrom: sentFromAddress,
                    }
                  : { sent: false },
                i18n,
              );
              if (settled.status === "cancelled" || settled.status === "failed")
                showDraftAgain();
              if (settled.status === "cancelled") return;
              await discardLocalDraft(settled.status);
              if (settled.status === "sent") {
                if (markDoneAfterSend) onMarkDone?.();
                markThreadAnswered(selectedEmailAccountId, settled.threadId);
                onSuccess?.(settled.messageId, settled.threadId);
                refetch?.();
                return;
              }
              if (settled.status === "failed" && settled.ownsNotification) {
                toastError({
                  description: getComposeErrorMessage(settled.error, i18n),
                });
              } else if (
                settled.status === "uncertain" &&
                settled.ownsNotification
              ) {
                showMaybeSent();
              }
            })
            .catch(() =>
              finishUndoSendToast(outcome.mutationId, { sent: false }, i18n),
            );
          return;
        }
        if (outcome.status === "failed" || outcome.status === "cancelled")
          showDraftAgain();
        await discardLocalDraft(outcome.status);
        if (outcome.status === "sent") {
          if (sentFromAddress) {
            const address = sentFromAddress;
            toastSuccess({ description: t`Sent from ${address}` });
          } else if (!isInlineReply) {
            const viewSentEmail = getViewSentEmail(
              outcome.messageId,
              outcome.threadId,
            );
            toastSuccess({
              description: t`Email sent!`,
              action: viewSentEmail
                ? { label: t`View`, onClick: viewSentEmail }
                : undefined,
            });
          }
          if (markDoneAfterSend) onMarkDone?.();
          markThreadAnswered(selectedEmailAccountId, outcome.threadId);
          onSuccess?.(outcome.messageId, outcome.threadId);
          refetch?.();
        } else if (outcome.status === "queued") {
          if (!isInlineReply)
            toastSuccess({
              description: i18n._(getQueuedEmailDescription(outcome.reason)),
            });
          if (markDoneAfterSend) onMarkDone?.();
          markThreadAnswered(selectedEmailAccountId, outcome.threadId);
          // A send that fails or is cancelled later was no answer.
          waitForQueuedSendToEnd({
            client,
            accountId: selectedEmailAccountId,
            operationId: outcome.operationId,
            threadId: outcome.threadId,
          })
            .then((settled) => {
              if (settled.status === "failed" || settled.status === "cancelled")
                unmarkThreadAnswered(selectedEmailAccountId, outcome.threadId);
            })
            .catch(() => undefined);
          onClose?.();
        } else if (outcome.status === "uncertain") {
          if (outcome.ownsNotification) showMaybeSent();
          onClose?.();
        } else if (outcome.status === "failed" && outcome.ownsNotification) {
          toastError({
            description: getComposeErrorMessage(outcome.error, i18n),
          });
        }
      } catch (error) {
        // biome-ignore lint/suspicious/noConsole: send failures stay visible in the browser console
        console.error(error);
        if (schedulesAtOnce) {
          failSchedule(
            t`Could not schedule this email. Check the thread status before trying again.`,
          );
          return;
        }
        setSubmissionError(
          t`Could not confirm delivery. Check the thread status before trying again.`,
        );
        toastError({
          description: t`There was an error sending the email :(`,
        });
      } finally {
        if (!deliveryAccepted) resumeProviderAutosave();
      }

      refetch?.();
    },
    [
      attachmentsRef,
      deliveryPath,
      providerDraftId,
      stopProviderAutosave,
      resumeProviderAutosave,
      canScheduleDelivery,
      initialDraft,
      isInlineReply,
      isNewCompose,
      fromAccounts,
      localDraftIdentity,
      sendAt,
      remindAt,
      requestId,
      draftKeyMessageId,
      draftQueueKey,
      captureDraft,
      clearLocalDraft,
      client,
      flushDraft,
      forgetAttachedComposeFiles,
      renewRequest,
      forwardedAttachmentCount,
      filesUnavailable,
      getViewSentEmail,
      mutate,
      onClose,
      onDeliveryStart,
      onRestore,
      onMarkDone,
      onSubmitting,
      onSuccess,
      preservedBlocks,
      providerDraftMessageId,
      refetch,
      replyingToEmail,
      selectedEmailAccountId,
      editorRef,
      pendingRecipientsRef,
      focusIncompleteRecipientFieldRef,
      sendAndMarkDoneButtonRef,
      setSubmissionError,
      t,
      i18n,
    ],
  );

  // A second submit gets the running one back, so the form stays submitting
  // until the first ends. While the sender is being changed nothing is sent.
  const onSubmit: SubmitHandler<ComposeFormValues, Promise<void> | undefined> =
    useCallback(
      (data, event) => {
        if (runningSubmit.current) return runningSubmit.current;
        const release = draft.activity.enter("sending");
        if (!release) return;
        const running = submit(data, event).finally(() => {
          release();
          runningSubmit.current = undefined;
        });
        runningSubmit.current = running;
        return running;
      },
      [submit, draft.activity.enter],
    );

  const sendDespiteWarnings = useCallback(() => {
    skipSendWarningsRef.current = true;
    setSendWarnings([]);
    formRef.current?.requestSubmit(warnedSubmitterRef.current);
  }, [formRef]);

  return {
    onSubmit,
    sendWarnings,
    dismissSendWarnings: () => setSendWarnings([]),
    sendDespiteWarnings,
  };
}

function getQueuedEmailDescription(
  reason: "offline" | "pending" | "blocked_auth",
) {
  if (reason === "offline") {
    return msg`Email queued. It will send when you're back online.`;
  }
  if (reason === "blocked_auth") {
    return msg`Email queued. Reconnect this account to send it.`;
  }
  return msg`Email queued and will keep sending in the background.`;
}

/**
 * SWR's `mutate` rejects when the revalidation request fails. These refreshes
 * run after the send is already scheduled, so a failure is stale data, not a
 * failed send, and must never surface as one.
 */
async function refreshScheduledEmails(
  mutate: ScopedMutator,
  emailAccountId: string,
  threadId: string | null,
) {
  const keys = [
    upcomingScheduledEmailsKey(emailAccountId),
    ...(threadId ? [threadScheduledEmailsKey(emailAccountId, threadId)] : []),
  ];
  await Promise.all(keys.map((key) => mutate(key).catch(() => {})));
}

/**
 * Shows a scheduled email in its thread before the server confirms it. The
 * server's row replaces it on the next refresh; the returned function takes
 * it back out if scheduling fails.
 */
function showScheduledEmail(
  mutate: ScopedMutator,
  emailAccountId: string,
  threadId: string | null,
  pending: { id: string; sendAt: string | null; remindAt: string | null },
) {
  if (!threadId || !pending.sendAt) return () => {};
  const key = threadScheduledEmailsKey(emailAccountId, threadId);
  const row: ScheduledEmailsResponse["scheduledEmails"][number] = {
    id: pending.id,
    threadId,
    status: "PENDING",
    sendAt: new Date(pending.sendAt),
    remindAt: pending.remindAt ? new Date(pending.remindAt) : null,
    reminderStatus: pending.remindAt ? "PENDING" : "NONE",
    sentAt: null,
    error: null,
    draftMessageIds: [],
    sentFrom: null,
  };
  mutate<ScheduledEmailsResponse>(
    key,
    (current) => ({
      scheduledEmails: [row, ...(current?.scheduledEmails ?? [])],
    }),
    { revalidate: false },
  );
  return () => {
    mutate<ScheduledEmailsResponse>(
      key,
      (current) => ({
        scheduledEmails: (current?.scheduledEmails ?? []).filter(
          (scheduled) => scheduled.id !== row.id,
        ),
      }),
      { revalidate: false },
    );
  };
}
