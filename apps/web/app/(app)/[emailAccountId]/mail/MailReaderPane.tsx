"use client";

import { type ComponentProps, memo, useCallback, useState } from "react";
import { Trans, useLingui } from "@lingui/react/macro";
import { OpenTagChips } from "@/components/tags/OpenTagChips";
import { PlaceSuggestions } from "@/components/tags/PlaceSuggestions";
import type { TagPlace } from "@/utils/engine/tags/place-types";
import { BufferedThreadReader } from "@/app/(app)/[emailAccountId]/mail/BufferedThreadReader";
import { MailPanelErrorBoundary } from "@/app/(app)/[emailAccountId]/mail/MailPanelErrorBoundary";
import { MessageActionsMenu } from "@/app/(app)/[emailAccountId]/mail/MessageActionsMenu";
import { useSidebar } from "@/components/ui/sidebar";
import { ThreadActionsMenu } from "@/app/(app)/[emailAccountId]/mail/ThreadActionsMenu";
import {
  ThreadReader,
  type ThreadReaderProps,
} from "@/app/(app)/[emailAccountId]/mail/ThreadReader";
import type { ThreadSelection } from "@/app/(app)/[emailAccountId]/mail/types";
import type { ThreadMessage } from "@/components/email-list/types";
import { useThreadPlans } from "@/hooks/useThreadPlans";
import { EmailAccountScopeProvider } from "@/providers/EmailAccountProvider";

const NO_PLANS: never[] = [];

type ReaderEmailAccount = ComponentProps<
  typeof EmailAccountScopeProvider
>["emailAccount"];

/**
 * The open conversation. Memoized so list snapshots, selection, and other
 * screen state only re-render it when something it shows has changed.
 */
export const MailReaderPane = memo(function MailReaderPane({
  readerEmailAccount,
  readerKey,
  planSelection,
  dataReady,
  onReady,
  onClose,
  showFixWithChat,
  lastMessage,
  lastReceivedMessage,
  isStarred,
  onToggleStar,
  onMarkSpam,
  onDelete,
  onLabel,
  onTags,
  tagPlace,
  onMove,
  onTranslate,
  onComment,
  onPrint,
  onCopy,
  isMenuOpen,
  onMenuOpenChange,
  onForward,
  ...readerProps
}: Omit<ThreadReaderProps, "onBackToInbox" | "menu" | "renderMessageMenu"> & {
  /** Undefined while the account owning the open thread is still loading. */
  readerEmailAccount: ReaderEmailAccount;
  /** The open thread, or null for the empty reader. */
  readerKey: string | null;
  /** The settled selection whose matched rules the message menus show. */
  planSelection: ThreadSelection | null;
  dataReady: boolean;
  onReady: (threadKey: string) => void;
  onClose: () => void;
  showFixWithChat: boolean;
  lastMessage: ThreadMessage | null;
  lastReceivedMessage: ThreadMessage | null;
  isStarred: boolean;
  onToggleStar: () => void;
  onMarkSpam: () => void;
  onDelete: () => void;
  onLabel?: () => void;
  onTags?: () => void;
  /** The open conversation, when tags are on and it can carry one. */
  tagPlace?: TagPlace | null;
  onMove?: () => void;
  onTranslate?: () => void;
  onComment?: () => void;
  onPrint?: () => void;
  onCopy?: () => void;
  isMenuOpen: boolean;
  onMenuOpenChange: (open: boolean) => void;
}) {
  const { t } = useLingui();
  const { toggleSidebar } = useSidebar();
  const planKey = planSelection
    ? `${planSelection.emailAccountId}:${planSelection.threadId}`
    : null;
  const [requestedPlanKey, setRequestedPlanKey] = useState<string | null>(null);
  const shouldFetchPlans = Boolean(planKey && requestedPlanKey === planKey);
  const { data: planData, isLoading: isLoadingPlans } = useThreadPlans({
    threadId: shouldFetchPlans ? planSelection?.threadId : undefined,
    emailAccountId: shouldFetchPlans
      ? planSelection?.emailAccountId
      : undefined,
  });
  const plans = planData?.plans ?? NO_PLANS;
  const requestPlans = useCallback(() => {
    if (planKey) setRequestedPlanKey(planKey);
  }, [planKey]);
  const renderMessageMenu = useCallback(
    (message: ThreadMessage) => (
      <MessageActionsMenu
        message={message}
        plans={plans}
        isLoadingPlans={shouldFetchPlans && isLoadingPlans}
        onOpenMenu={requestPlans}
        showFixWithChat={showFixWithChat}
      />
    ),
    [plans, shouldFetchPlans, isLoadingPlans, requestPlans, showFixWithChat],
  );

  if (readerKey && !readerEmailAccount) {
    return (
      <div
        aria-label={t`Loading`}
        className="flex min-h-0 min-w-0 flex-1 items-center justify-center text-muted-foreground text-sm"
        role="status"
      >
        <Trans>Loading…</Trans>
      </div>
    );
  }

  return (
    <MailPanelErrorBoundary
      resetKey={readerKey ?? "empty"}
      title={t`Unable to show this conversation`}
      onBack={onClose}
      onError={() => onReady(readerKey ?? "empty")}
    >
      <EmailAccountScopeProvider emailAccount={readerEmailAccount}>
        <BufferedThreadReader
          key={readerEmailAccount?.id ?? "empty"}
          threadKey={readerKey ?? "empty"}
          dataReady={dataReady}
          onReady={onReady}
        >
          <ThreadReader
            {...readerProps}
            onForward={onForward}
            onDelete={onDelete}
            onMove={onMove}
            showChat={showFixWithChat}
            onBackToInbox={onClose}
            renderMessageMenu={renderMessageMenu}
            menu={
              <>
                {tagPlace ? <OpenTagChips enabled place={tagPlace} /> : null}
                {tagPlace ? (
                  <PlaceSuggestions enabled place={tagPlace} />
                ) : null}
                <ThreadActionsMenu
                  showActionShortcuts={readerProps.showActionShortcuts}
                  message={lastMessage}
                  receivedMessage={lastReceivedMessage}
                  isStarred={isStarred}
                  onToggleStar={onToggleStar}
                  onMarkSpam={onMarkSpam}
                  onDelete={onDelete}
                  onLabel={onLabel}
                  onTags={onTags}
                  onMove={onMove}
                  onTranslate={onTranslate}
                  onComment={onComment}
                  onPrint={onPrint}
                  onCopy={onCopy}
                  onForward={onForward}
                  onChat={
                    showFixWithChat
                      ? () => toggleSidebar(["chat-sidebar"])
                      : undefined
                  }
                  open={isMenuOpen}
                  onOpenChange={onMenuOpenChange}
                />
              </>
            }
          />
        </BufferedThreadReader>
      </EmailAccountScopeProvider>
    </MailPanelErrorBoundary>
  );
});
