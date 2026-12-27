"use client";

import { memo, useMemo, type Ref } from "react";
import { CopyIcon, PaperclipIcon } from "lucide-react";
import { Trans, useLingui } from "@lingui/react/macro";
import { MailThreadRow } from "@inboxzero/mail-ui/MailThreadRow";
import { isThreadStarred } from "@/app/(app)/[emailAccountId]/mail/star-state";
import { tagChipElements } from "@/components/tags/TagChips";
import { acceptOrRefuse } from "@/components/tags/tag-actions";
import { useTagContext } from "@/components/tags/use-tag-text";
import { usePlaceTags, useTagMenu } from "@/components/tags/use-tags";
import { useAccount } from "@/providers/EmailAccountProvider";
import { MailLabelChip } from "@/app/(app)/[emailAccountId]/mail/MailLabelChip";
import {
  getThreadFolder,
  isThreadUnread,
} from "@/app/(app)/[emailAccountId]/mail/read-state";
import { getListParticipantMessages } from "@/utils/mail-engine/list-thread";
import { getThreadParticipantNames } from "@/app/(app)/[emailAccountId]/mail/thread-participants";
import type {
  ListThread,
  MailLayoutMode,
} from "@/app/(app)/[emailAccountId]/mail/types";
import { SentMessageOpenStatus } from "@/components/email-list/SentMessageOpenStatus";
import { countSentMessageRecipients } from "@/utils/email/sent-message-open/sent-message-open";
import { getEmailThreadLabels } from "@/components/EmailMessageCellLabels";
import { toastError, toastSuccess } from "@/components/Toast";
import { Tooltip } from "@/components/Tooltip";
import { Checkbox } from "@/components/ui/checkbox";
import { getMailRowCheckboxClassName } from "@/app/(app)/[emailAccountId]/mail/SelectAllCheckbox";
import type { EmailLabels } from "@/providers/email-label-types";
import {
  formatDayAtTime,
  formatShortDate,
  internalDateToDate,
} from "@/utils/date";
import { decodeSnippet } from "@/utils/gmail/decode";
import { GmailLabel } from "@/utils/gmail/label";
import { getConversationSubject } from "@/utils/email/subject";
import { getThreadOtpCode } from "./otp-code";
import {
  ThreadRowActions,
  type ThreadRowAction,
} from "@/app/(app)/[emailAccountId]/mail/ThreadRowActions";
import { useMailboxDisplays } from "@/app/(app)/[emailAccountId]/mail/MailboxDisplayContext";

export type ThreadRowProps = {
  thread: ListThread;
  /** Position in the rendered list — selection and focus are index-addressed. */
  index: number;
  layout: MailLayoutMode;
  userEmail: string;
  userLabels: EmailLabels;
  isFocused: boolean;
  isSelected: boolean;
  /** Keeps every checkbox visible once the list has a selection. */
  hasAnySelection: boolean;
  compact?: boolean;
  /** Wraps the snippet onto its own line so more of it is readable. */
  expandedPreview?: boolean;
  selectionEnabled?: boolean;
  onOpen: (index: number) => void;
  onToggleSelect: (index: number) => void;
  onSelectRangeTo: (index: number) => void;
  rowRef?: Ref<HTMLDivElement>;
  /** Archive, Snooze or Delete this row's thread, on the row's own mailbox. */
  /** Set in the Snoozed list: the row says until when and offers Back to inbox now. */
  snoozedUntil?: Date;
  onRowAction?: (action: ThreadRowAction, thread: ListThread) => void;
  putBackView?: boolean;
  /** This tab, or another, holds an unsent reply for the thread. */
  hasLocalDraft?: boolean;
  sentMessageOpen?: {
    firstOpenedAt: string | null;
    lastOpenedAt: string | null;
    openCount: number;
    autoLoadedAt?: string | null;
    fileFirstOpenedAt?: string | null;
    fileLastOpenedAt?: string | null;
    fileOpenCount?: number;
  };
};

export const ThreadRow = memo(function ThreadRow({
  thread,
  index,
  layout,
  userEmail,
  userLabels,
  isFocused,
  isSelected,
  hasAnySelection,
  compact = false,
  expandedPreview = false,
  selectionEnabled = true,
  onOpen,
  onToggleSelect,
  onSelectRangeTo,
  rowRef,
  onRowAction,
  putBackView = false,
  snoozedUntil,
  hasLocalDraft = false,
  sentMessageOpen,
}: ThreadRowProps) {
  const { t, i18n } = useLingui();
  const message = thread.messages.at(-1);
  const labels = useMemo(
    () =>
      getEmailThreadLabels({
        messages: thread.messages,
        userLabels,
      }),
    [thread.messages, userLabels],
  );
  const account = "account" in thread ? thread.account : null;
  const { emailAccountId: currentAccountId } = useAccount();
  const tagMenu = useTagMenu();
  const tagCtx = useTagContext();
  const tagAccountId = account?.id ?? currentAccountId;
  // An email conversation older than the reader's start is not in the engine.
  const tagsAfter = tagMenu.mailAfter[tagAccountId];
  const lastDate = message ? internalDateToDate(message.internalDate) : null;
  const tagPlace = useMemo(
    () => ({
      kind: "email" as const,
      emailAccountId: tagAccountId,
      threadId: thread.id,
    }),
    [tagAccountId, thread.id],
  );
  const placeTags = usePlaceTags(
    tagPlace,
    tagMenu.enabled &&
      !!tagsAfter &&
      !!lastDate &&
      lastDate.getTime() >= new Date(tagsAfter).getTime(),
  );
  const tagChips = useMemo(
    () =>
      placeTags
        ? tagChipElements(placeTags.tags, {
            onAccept: (tag) =>
              acceptOrRefuse({
                ctx: tagCtx,
                place: tagPlace,
                current: placeTags,
                tag,
                state: "on",
              }),
            onRemove: (tag) =>
              acceptOrRefuse({
                ctx: tagCtx,
                place: tagPlace,
                current: placeTags,
                tag,
                state: "off",
              }),
          })
        : [],
    [placeTags, tagPlace, tagCtx],
  );
  const mailbox = useMailboxDisplays()[account?.id ?? ""];
  const accountEmail = account?.email ?? userEmail;
  const participantSummary = useMemo(
    () =>
      getThreadParticipantNames(
        getListParticipantMessages(thread),
        accountEmail,
        t`me`,
      ).join(", "),
    [thread, accountEmail, t],
  );

  if (!message) return null;

  const chips = labels.slice(0, layout === "list" && !compact ? 3 : 2);
  const isDraft =
    hasLocalDraft ||
    thread.hasDraft ||
    thread.messages.some((message) =>
      message.labelIds?.includes(GmailLabel.DRAFT),
    );
  const hasAttachment = thread.messages.some(
    (message) => message.hasAttachment,
  );
  const snoozedUntilLabel = snoozedUntil
    ? formatDayAtTime(snoozedUntil, i18n)
    : "";
  const snippet = decodeSnippet(thread.snippet || message.snippet);
  const otpCode = getThreadOtpCode(thread, userLabels);

  return (
    <MailThreadRow
      accountAvatar={
        account ? <MailboxTag account={account} mailbox={mailbox} /> : null
      }
      hoverActions={
        onRowAction ? (
          <ThreadRowActions
            onAction={(action) => onRowAction(action, thread)}
            snoozed={Boolean(snoozedUntil)}
            putBack={putBackView || Boolean(getThreadFolder(thread.messages))}
          />
        ) : undefined
      }
      compact={compact}
      date={
        <div className="flex items-center justify-end gap-1.5">
          {hasAttachment ? (
            <>
              <PaperclipIcon
                aria-hidden
                className="size-3.5 shrink-0 text-muted-foreground"
              />
              <span className="sr-only">
                <Trans>Has attachment</Trans>
              </span>
            </>
          ) : null}
          {sentMessageOpen ? (
            <SentMessageOpenStatus
              compact
              open={sentMessageOpen}
              recipientCount={countSentMessageRecipients(message?.headers)}
            />
          ) : null}
          <span className="shrink-0 whitespace-nowrap text-muted-foreground text-xs">
            {snoozedUntil
              ? t`Until ${snoozedUntilLabel}`
              : formatShortDate(internalDateToDate(message.internalDate), {
                  lowercase: true,
                  locale: i18n.locale,
                })}
          </span>
        </div>
      }
      expandedPreview={expandedPreview}
      hasAnySelection={hasAnySelection}
      index={index}
      isDraft={isDraft}
      isFocused={isFocused}
      isSelected={isSelected}
      isStarred={isThreadStarred(thread.messages)}
      isUnread={isThreadUnread(thread.messages)}
      labels={[
        ...tagChips,
        ...chips.map((label) => (
          <MailLabelChip color={label.color} key={label.id} name={label.name} />
        )),
        ...(otpCode ? [<OtpCodeButton code={otpCode} key="otp-code" />] : []),
      ]}
      layout={layout}
      messageCount={thread.messages.length}
      onOpen={onOpen}
      onSelectRangeTo={onSelectRangeTo}
      onToggleSelect={onToggleSelect}
      participantSummary={participantSummary}
      renderSelectionControl={({ ariaLabel, checked, onClick, visible }) => (
        // Opening above would cover the select-all checkbox for the first row.
        <Tooltip shortcuts={["select"]} side="right">
          <Checkbox
            aria-label={ariaLabel}
            checked={checked}
            className={getMailRowCheckboxClassName(visible)}
            onClick={onClick}
          />
        </Tooltip>
      )}
      rowRef={rowRef}
      selectionEnabled={selectionEnabled}
      snippet={snippet}
      strings={{
        draft: t`Draft`,
        starredConversation: t`Starred conversation`,
        selectConversation: (participants) =>
          t`Select conversation with ${participants}`,
      }}
      subject={getConversationSubject(thread.messages)}
    />
  );
});

function OtpCodeButton({ code }: { code: string }) {
  const { t } = useLingui();
  return (
    <button
      aria-label={t`Copy code ${code}`}
      className="inline-flex shrink-0 items-center gap-1 rounded-md border border-border bg-background px-1.5 py-px font-medium text-foreground text-xs tabular-nums leading-4 hover:bg-muted"
      onClick={async (event) => {
        event.stopPropagation();
        try {
          await navigator.clipboard.writeText(code);
          toastSuccess({ description: t`Code copied` });
        } catch {
          toastError({ description: t`Failed to copy code` });
        }
      }}
      // Enter would otherwise bubble to the row and open the thread.
      onKeyDown={(event) => event.stopPropagation()}
      type="button"
    >
      {code}
      <CopyIcon aria-hidden className="size-3 text-muted-foreground" />
    </button>
  );
}

function MailboxTag({
  account,
  mailbox,
}: {
  account: { email: string; name: string | null };
  mailbox?: { name: string; color: { value: string } };
}) {
  const { t } = useLingui();
  const name = mailbox?.name ?? account.email.split("@")[0];
  return (
    <span
      className="inline-flex max-w-32 shrink-0 items-center gap-1.5 text-muted-foreground text-xs"
      title={account.email}
    >
      <span
        aria-hidden
        className="size-2 shrink-0 rounded-[2px]"
        style={{ backgroundColor: mailbox?.color.value ?? "#64748b" }}
      />
      <span className="sr-only">{t`Inbox:`}</span>
      <span className="truncate">{name}</span>
    </span>
  );
}
