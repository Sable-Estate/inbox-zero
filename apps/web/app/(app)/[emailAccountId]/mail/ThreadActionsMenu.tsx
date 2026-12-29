"use client";

import { useState } from "react";
import { Trans, useLingui } from "@lingui/react/macro";
import {
  ArchiveIcon,
  ArrowBigUpIcon,
  ArchiveRestoreIcon,
  ExternalLinkIcon,
  ForwardIcon,
  FolderInputIcon,
  LanguagesIcon,
  MailXIcon,
  MessageCircleIcon,
  MessageSquareIcon,
  MoreHorizontalIcon,
  PrinterIcon,
  CopyIcon,
  ShieldAlertIcon,
  StarIcon,
  StarOffIcon,
  Trash2Icon,
  TagIcon,
  TagsIcon,
  WandSparklesIcon,
} from "lucide-react";
import { RuleDialog } from "@/app/(app)/[emailAccountId]/assistant/RuleDialog";
import { useSenderCommands } from "@/app/(app)/[emailAccountId]/mail/use-sender-commands";
import { getEmailMessageCellActions } from "@/components/EmailMessageCellActions";
import { AddToProjectMenuItem } from "@/components/AddToProject";
import { Kbd } from "@/components/Kbd";
import { Button } from "@/components/ui/button";
import { touchTarget } from "@/components/email-list/touch-target";
import { Tooltip } from "@/components/Tooltip";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  getShortcutHint,
  getShortcutKeyLabels,
  type ShortcutId,
} from "@/lib/shortcuts/registry";
import { useAccount } from "@/providers/EmailAccountProvider";
import { isGoogleProvider } from "@/utils/email/provider-types";
import { useIsMobile } from "@/hooks/use-mobile";
import { ConditionType } from "@/utils/config";
import { extractEmailAddress, extractNameFromEmail } from "@/utils/email";
import { getOpenInMailboxLabel } from "@/utils/url";
import type { ParsedMessage } from "@/utils/types";

export type ThreadActionsMenuProps = {
  message: ParsedMessage | null;
  /** The newest message someone else sent, whose sender a new rule targets. */
  receivedMessage: ParsedMessage | null;
  showActionShortcuts?: boolean;
  isStarred: boolean;
  onToggleStar: () => void;
  onMarkSpam: () => void;
  onDelete: () => void;
  onLabel?: () => void;
  /** Omitted when tags are off or this conversation cannot carry one. */
  onTags?: () => void;
  onMove?: () => void;
  onTranslate?: () => void;
  onComment?: () => void;
  onPrint?: () => void;
  onCopy?: () => void;
  /** On phone, the reply bar drops Forward here instead of showing it. */
  onForward?: () => void;
  /** On phone, the toolbar drops the chat button here instead of showing it. */
  onChat?: () => void;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
};

/**
 * Thread-wide actions in the reader toolbar.
 */
export function ThreadActionsMenu({
  message,
  receivedMessage,
  showActionShortcuts = true,
  isStarred,
  onToggleStar,
  onMarkSpam,
  onDelete,
  onLabel,
  onTags,
  onMove,
  onTranslate,
  onComment,
  onPrint,
  onCopy,
  onForward,
  onChat,
  open,
  onOpenChange,
}: ThreadActionsMenuProps) {
  const { t } = useLingui();
  const { provider, userEmail, emailAccountId } = useAccount();
  const isMobile = useIsMobile();
  const [isRuleDialogOpen, setIsRuleDialogOpen] = useState(false);
  const senderFrom = receivedMessage?.headers.from ?? "";
  const senderEmail = extractEmailAddress(senderFrom);
  const {
    canUnsubscribe,
    canManageAutoArchive,
    isUnsubscribeDisabled,
    unsubscribeLabel,
    isAutoArchived,
    isAutoArchiveStatusLoading,
    isUpdatingAutoArchive,
    onToggleAutoArchive,
    onUnsubscribe,
    PremiumModal,
  } = useSenderCommands(receivedMessage ?? message);
  const openUrl = message
    ? getEmailMessageCellActions({
        externalUrl: message.externalUrl,
        messageId: message.id,
        provider,
        threadId: message.threadId,
        userEmail,
      })?.openUrl
    : undefined;

  return (
    <>
      {canUnsubscribe ? (
        <Tooltip hide={!showActionShortcuts} shortcuts={["unsubscribe"]}>
          <Button
            className={touchTarget}
            disabled={isUnsubscribeDisabled}
            onClick={onUnsubscribe}
            size="xs-2"
            variant="outline"
          >
            <MailXIcon className="mr-1.5 size-3.5" />
            <Trans>Unsubscribe</Trans>
          </Button>
        </Tooltip>
      ) : null}

      <DropdownMenu onOpenChange={onOpenChange} open={open}>
        <DropdownMenuTrigger asChild>
          <Button
            aria-label={t`More actions`}
            className={touchTarget}
            size="iconXs"
            variant="ghost"
          >
            <MoreHorizontalIcon className="size-3.5" />
          </Button>
        </DropdownMenuTrigger>

        <DropdownMenuContent
          align="end"
          className="w-80 max-w-[calc(100vw-1rem)]"
          onEscapeKeyDown={(event) => event.stopPropagation()}
        >
          {isMobile && onForward && (
            <DropdownMenuItem onSelect={onForward}>
              <ForwardIcon className="mr-2 size-4" />
              <Trans>Forward</Trans>
              {showActionShortcuts && <MenuShortcut id="forward" />}
            </DropdownMenuItem>
          )}

          {isMobile && onChat && (
            <DropdownMenuItem onSelect={onChat}>
              <MessageCircleIcon className="mr-2 size-4" />
              <Trans>Chat about this email</Trans>
            </DropdownMenuItem>
          )}

          {onLabel && (
            <DropdownMenuItem onSelect={onLabel}>
              <TagIcon className="mr-2 size-4" />
              <Trans>Label</Trans>
              {showActionShortcuts && <MenuShortcut id="label" />}
            </DropdownMenuItem>
          )}

          {onTags && (
            <DropdownMenuItem onSelect={onTags}>
              <TagsIcon className="mr-2 size-4" />
              <Trans>Tags</Trans>
              {showActionShortcuts && <MenuShortcut id="tags" />}
            </DropdownMenuItem>
          )}

          {onMove && (
            <DropdownMenuItem onSelect={onMove}>
              <FolderInputIcon className="mr-2 size-4" />
              <Trans>Move</Trans>
              {showActionShortcuts && <MenuShortcut id="move" />}
            </DropdownMenuItem>
          )}

          {message && (
            <AddToProjectMenuItem
              target={{
                kind: "thread",
                emailAccountId,
                id: message.threadId,
              }}
              source={isGoogleProvider(provider) ? "gmail" : "microsoft_mail"}
              canAdd={
                !(message.labelIds ?? []).some((label) =>
                  ["DRAFT", "SPAM", "TRASH"].includes(label),
                )
              }
            />
          )}

          <DropdownMenuItem onSelect={onToggleStar}>
            {isStarred ? (
              <StarOffIcon className="mr-2 size-4" />
            ) : (
              <StarIcon className="mr-2 size-4" />
            )}
            {isStarred ? <Trans>Unstar</Trans> : <Trans>Star</Trans>}
            {showActionShortcuts && <MenuShortcut id="star" />}
          </DropdownMenuItem>

          <DropdownMenuSeparator />

          <DropdownMenuItem onSelect={onDelete}>
            <Trash2Icon aria-hidden className="mr-2 size-4" />
            <Trans>Delete</Trans>
            {showActionShortcuts && <MenuShortcut id="delete" />}
          </DropdownMenuItem>

          <DropdownMenuItem onSelect={onMarkSpam}>
            <ShieldAlertIcon className="mr-2 size-4" />
            <Trans>Mark as spam</Trans>
            {showActionShortcuts && <MenuShortcut id="markSpam" />}
          </DropdownMenuItem>

          {canManageAutoArchive ? (
            <DropdownMenuItem
              disabled={isUnsubscribeDisabled}
              onSelect={onUnsubscribe}
            >
              <MailXIcon className="mr-2 size-4" />
              {unsubscribeLabel}
              {showActionShortcuts && <MenuShortcut id="unsubscribe" />}
            </DropdownMenuItem>
          ) : null}

          {(onTranslate ||
            onComment ||
            onPrint ||
            onCopy ||
            canManageAutoArchive ||
            senderEmail) && <DropdownMenuSeparator />}

          {onComment && (
            <DropdownMenuItem onSelect={onComment}>
              <MessageSquareIcon className="mr-2 size-4" />
              <Trans>Comment</Trans>
              <MenuShortcut id="openTeamComments" />
            </DropdownMenuItem>
          )}

          {canManageAutoArchive ? (
            <DropdownMenuItem
              disabled={isAutoArchiveStatusLoading || isUpdatingAutoArchive}
              onSelect={onToggleAutoArchive}
            >
              {isAutoArchived ? (
                <ArchiveRestoreIcon className="mr-2 size-4" />
              ) : (
                <ArchiveIcon className="mr-2 size-4" />
              )}
              {isAutoArchived ? (
                <Trans>Disable auto archive</Trans>
              ) : (
                <Trans>Auto archive future emails</Trans>
              )}
              {showActionShortcuts && <MenuShortcut id="toggleAutoArchive" />}
            </DropdownMenuItem>
          ) : null}

          {senderEmail ? (
            <DropdownMenuItem onSelect={() => setIsRuleDialogOpen(true)}>
              <WandSparklesIcon className="mr-2 size-4" />
              <Trans>Create rule for sender</Trans>
            </DropdownMenuItem>
          ) : null}

          {onTranslate && (
            <DropdownMenuItem onSelect={onTranslate}>
              <LanguagesIcon className="mr-2 size-4" />
              <Trans>Translate</Trans>
              <MenuShortcut id="translate" />
            </DropdownMenuItem>
          )}

          {onCopy && (
            <DropdownMenuItem onSelect={onCopy}>
              <CopyIcon className="mr-2 size-4" />
              <Trans>Copy email</Trans>
              <MenuShortcut id="copyEmail" />
            </DropdownMenuItem>
          )}

          {onPrint && (
            <DropdownMenuItem onSelect={onPrint}>
              <PrinterIcon className="mr-2 size-4" />
              <Trans>Print</Trans>
            </DropdownMenuItem>
          )}

          {openUrl ? <DropdownMenuSeparator /> : null}

          {openUrl ? (
            <DropdownMenuItem asChild>
              <a href={openUrl} rel="noopener noreferrer" target="_blank">
                <ExternalLinkIcon className="mr-2 size-4" />
                {getOpenInMailboxLabel(provider) ?? t`Open in email provider`}
                {showActionShortcuts && <MenuShortcut id="openExternal" />}
              </a>
            </DropdownMenuItem>
          ) : null}
        </DropdownMenuContent>
      </DropdownMenu>

      <PremiumModal />

      {senderEmail ? (
        <RuleDialog
          isOpen={isRuleDialogOpen}
          onClose={() => setIsRuleDialogOpen(false)}
          initialRule={{
            name: `Emails from ${extractNameFromEmail(senderFrom)}`,
            conditions: [{ type: ConditionType.STATIC, from: senderEmail }],
          }}
        />
      ) : null}
    </>
  );
}

function MenuShortcut({ id }: { id: ShortcutId }) {
  return (
    <span className="ml-auto flex items-center gap-1">
      <span className="sr-only">{getShortcutHint(id)}</span>
      {getShortcutKeyLabels(id).map((key, index) => (
        <Kbd
          aria-hidden
          className="h-5 min-w-5 px-1.5 font-sans text-[11px]"
          key={`${index}-${key}`}
        >
          {key === "shift" ? <ArrowBigUpIcon className="size-3.5" /> : key}
        </Kbd>
      ))}
    </span>
  );
}
