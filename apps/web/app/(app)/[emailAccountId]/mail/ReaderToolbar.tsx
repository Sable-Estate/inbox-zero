"use client";

import type { ReactElement, ReactNode } from "react";
import type { I18n, MessageDescriptor } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import {
  ArchiveIcon,
  ArchiveRestoreIcon,
  ArrowLeftIcon,
  ChevronsDownUpIcon,
  ClockIcon,
  ChevronsUpDownIcon,
  MessageCircleIcon,
  MailIcon,
  MailOpenIcon,
  UsersIcon,
  Trash2Icon,
  FolderInputIcon,
  ChevronUpIcon,
  ChevronDownIcon,
} from "lucide-react";
import {
  MailReaderToolbar,
  type MailReaderToolbarButton,
} from "@inboxzero/mail-ui/MailReaderSurface";
import { MailLabelChip } from "@/app/(app)/[emailAccountId]/mail/MailLabelChip";
import type { EmailMessageCellLabel } from "@/components/EmailMessageCellLabels";
import { SnoozeButton } from "@/app/(app)/[emailAccountId]/mail/SnoozeButton";
import { Tooltip } from "@/components/Tooltip";
import { useSidebar } from "@/components/ui/sidebar";
import { Button } from "@/components/ui/button";
import { touchTargetMd as touchTarget } from "@/components/email-list/touch-target";
import { cn } from "@/utils";

type ReaderToolbarProps = {
  subject: string;
  isStarred: boolean;
  isUnread: boolean;
  labels: EmailMessageCellLabel[];
  /**
   * Chips navigate to a label's view and nothing else: a label carries no
   * reason, because several rules — or none at all — can put one on a thread.
   * The "why" is rule-scoped and lives in `menu`.
   */
  labelHref: (labelId: string) => string;
  onRemoveLabel?: (labelId: string) => void;
  onBackToInbox: () => void;
  onSnooze: () => void;
  /** Set for an email in the Snoozed list: ends the snooze in place of Snooze. */
  onEndSnooze?: () => void;
  onArchive: () => void;
  onDelete?: () => void;
  onMove?: () => void;
  /** Where the open email sits in the list, with previous and next. */
  position?: {
    index: number;
    total: number;
    onPrevious?: () => void;
    onNext?: () => void;
  };
  /** Set when the thread is already archived; swaps out the Archive button. */
  onMoveToInbox?: () => void;
  /** Set in Trash and Spam: the one way out, in place of Archive and Snooze. */
  onPutBack?: () => void;
  onMarkRead: () => void;
  onMarkUnread: () => void;
  showActionShortcuts?: boolean;
  showChat?: boolean;
  /** The ⋯ dropdown, i.e. `ThreadActionsMenu`, composed by the shell. */
  menu?: ReactNode;
  messageExpansion?: {
    allExpanded: boolean;
    canExpand: boolean;
    onToggleAll: () => void;
  };
  /** Shows or hides the panel of everyone on the thread. */
  participantsPanel?: { isOpen: boolean; onToggle: () => void };
};

/**
 * The reader's header: what the thread is, and what you can do to it.
 */
export function ReaderToolbar({
  subject,
  isStarred,
  isUnread,
  labels,
  labelHref,
  onRemoveLabel,
  onBackToInbox,
  onSnooze,
  onEndSnooze,
  onArchive,
  onDelete,
  onMove,
  position,
  onMoveToInbox,
  onPutBack,
  onMarkRead,
  onMarkUnread,
  menu,
  showActionShortcuts = true,
  showChat = true,
  messageExpansion,
  participantsPanel,
}: ReaderToolbarProps) {
  const { t, i18n } = useLingui();
  const { toggleSidebar } = useSidebar();
  const current = position ? position.index + 1 : 0;
  const total = position?.total ?? 0;
  return (
    <MailReaderToolbar
      icons={{
        archive: <ArchiveIcon className="size-3.5" />,
        back: <ArrowLeftIcon className="size-3.5" />,
        collapse_all: <ChevronsDownUpIcon className="size-3.5" />,
        expand_all: <ChevronsUpDownIcon className="size-3.5" />,
        mark_read: <MailOpenIcon className="size-3.5" />,
        move_to_inbox: <ArchiveRestoreIcon className="size-3.5" />,
        mark_unread: <MailIcon className="size-3.5" />,
      }}
      isStarred={isStarred}
      isUnread={isUnread}
      labelChips={labels.map((label) => (
        <MailLabelChip
          color={label.color}
          href={labelHref(label.id)}
          key={label.id}
          name={label.name}
          onRemove={onRemoveLabel ? () => onRemoveLabel(label.id) : undefined}
        />
      ))}
      menu={
        <>
          {onEndSnooze ? (
            <Button
              className={cn("gap-1.5", touchTarget)}
              onClick={onEndSnooze}
              size="xs-2"
              variant="ghost"
            >
              <ClockIcon aria-hidden className="size-3.5" />
              {t`Back to inbox now`}
            </Button>
          ) : onPutBack ? null : (
            <SnoozeButton onClick={onSnooze} touchClassName={touchTarget} />
          )}
          {onDelete ? (
            <Button
              className={cn("gap-1.5 max-md:hidden", touchTarget)}
              onClick={onDelete}
              size="xs-2"
              variant="ghost"
            >
              <Trash2Icon aria-hidden className="size-3.5" />
              <span className="max-md:sr-only">{t`Delete`}</span>
            </Button>
          ) : null}
          {onMove ? (
            <Button
              className={cn("gap-1.5 max-md:hidden", touchTarget)}
              onClick={onMove}
              size="xs-2"
              variant="ghost"
            >
              <FolderInputIcon aria-hidden className="size-3.5" />
              <span className="max-md:sr-only">{t`Move`}</span>
            </Button>
          ) : null}
          {showChat && (
            <Button
              aria-label={t`Chat about this email`}
              className="max-md:hidden"
              title={t`Chat about this email`}
              size="iconXs"
              variant="ghost"
              onClick={() => toggleSidebar(["chat-sidebar"])}
            >
              <MessageCircleIcon className="size-3.5" />
            </Button>
          )}
          {participantsPanel ? (
            <Button
              aria-label={t`Everyone on this thread`}
              aria-pressed={participantsPanel.isOpen}
              className={touchTarget}
              onClick={participantsPanel.onToggle}
              size="iconXs"
              title={t`Everyone on this thread`}
              variant="ghost"
            >
              <UsersIcon className="size-3.5" />
            </Button>
          ) : null}
          {menu}
          {position ? (
            <div className="ml-auto flex items-center gap-1 text-muted-foreground text-xs">
              <span className="tabular-nums">{t`${current} of ${total}`}</span>
              <Button
                aria-label={t`Previous email`}
                className={touchTarget}
                disabled={!position.onPrevious}
                onClick={position.onPrevious}
                size="iconXs"
                variant="ghost"
              >
                <ChevronUpIcon className="size-3.5" />
              </Button>
              <Button
                aria-label={t`Next email`}
                className={touchTarget}
                disabled={!position.onNext}
                onClick={position.onNext}
                size="iconXs"
                variant="ghost"
              >
                <ChevronDownIcon className="size-3.5" />
              </Button>
            </div>
          ) : null}
        </>
      }
      messageExpansion={messageExpansion}
      onArchive={onArchive}
      onMoveToInbox={onPutBack ?? onMoveToInbox}
      onBackToInbox={onBackToInbox}
      onMarkRead={onMarkRead}
      onMarkUnread={onMarkUnread}
      renderActionTooltip={(button, children) =>
        renderActionTooltip(
          button,
          children,
          i18n,
          showActionShortcuts,
          Boolean(onPutBack),
        )
      }
      renderButton={(button) => renderButton(button, i18n, Boolean(onPutBack))}
      strings={{
        starredConversation: t`Starred conversation`,
        threadActions: t`Thread actions`,
      }}
      subject={subject}
    />
  );
}

function buttonLabel(
  action: MailReaderToolbarButton["action"],
  i18n: I18n,
  putBack: boolean,
) {
  if (putBack && action === "move_to_inbox") return i18n._(msg`Put back`);
  return i18n._(TOOLBAR_BUTTON_LABELS[action]);
}

function renderButton(
  button: MailReaderToolbarButton,
  i18n: I18n,
  putBack: boolean,
) {
  // The shared toolbar names its buttons in English.
  const label = buttonLabel(button.action, i18n, putBack);
  const showsWord =
    button.action === "archive" || button.action === "move_to_inbox";
  return (
    <Button
      aria-label={label}
      className={cn(showsWord && "gap-1.5", touchTarget)}
      onClick={button.onClick}
      size={showsWord ? "xs-2" : "iconXs"}
      title={button.title ? label : undefined}
      variant="ghost"
    >
      {button.icon}
      {showsWord ? <span className="hidden md:inline">{label}</span> : null}
    </Button>
  );
}

function renderActionTooltip(
  button: MailReaderToolbarButton,
  children: ReactElement,
  i18n: I18n,
  showActionShortcuts: boolean,
  putBack: boolean,
) {
  if (!showActionShortcuts || putBack) {
    return (
      <Tooltip content={buttonLabel(button.action, i18n, putBack)}>
        {children}
      </Tooltip>
    );
  }
  if (button.action === "archive") {
    return <Tooltip shortcuts={["archive"]}>{children}</Tooltip>;
  }
  if (button.action === "move_to_inbox") {
    return <Tooltip content={i18n._(msg`Move to inbox`)}>{children}</Tooltip>;
  }
  if (button.action === "mark_unread") {
    return <Tooltip shortcuts={["markUnread"]}>{children}</Tooltip>;
  }
  if (button.action === "mark_read") {
    return <Tooltip content={i18n._(msg`Mark as read`)}>{children}</Tooltip>;
  }
  return children;
}

const TOOLBAR_BUTTON_LABELS: Record<
  MailReaderToolbarButton["action"],
  MessageDescriptor
> = {
  back: msg`Back to inbox`,
  expand_all: msg`Expand all messages`,
  collapse_all: msg`Collapse all messages`,
  archive: msg`Archive`,
  move_to_inbox: msg`Move to inbox`,
  mark_read: msg`Mark as read`,
  mark_unread: msg`Mark as unread`,
};
