import { Trans } from "@lingui/react/macro";
import { ForwardIcon, ReplyAllIcon, ReplyIcon } from "lucide-react";
import { Tooltip } from "@/components/Tooltip";
import { Button } from "@/components/ui/button";
import { useIsMobile } from "@/hooks/use-mobile";

/** A pending assistant-drafted reply, gating auto-open on this button instead. */
export type AssistantDraftReview = {
  /** Whether the draft's composer has already been opened once in this view. */
  reviewed: boolean;
  onReview: () => void;
};

/**
 * The always-visible Reply / Reply all / Forward bar under an open thread.
 * Docked to the bottom of the reader so it stays in view while the thread
 * scrolls; the reader hides it while a reply or forward composer is open.
 */
export function ThreadReplyBar({
  canReplyAll,
  onReply,
  onReplyAll,
  onForward,
  assistantDraft,
}: {
  canReplyAll: boolean;
  onReply: () => void;
  onReplyAll: () => void;
  onForward: () => void;
  /** Shown as the bar's first, primary button instead of Reply. */
  assistantDraft?: AssistantDraftReview;
}) {
  const isMobile = useIsMobile();
  return (
    <div className="sticky bottom-0 z-10 -mx-3 flex gap-2 border-t bg-background px-3 py-2 sm:-mx-4 sm:px-4">
      {assistantDraft ? (
        <Button
          className="h-11 min-w-0 flex-1 gap-1.5 sm:h-9 sm:flex-initial"
          onClick={assistantDraft.onReview}
          variant="default"
        >
          <ReplyIcon className="size-3.5 shrink-0" />
          {assistantDraft.reviewed ? (
            <Trans>Continue draft</Trans>
          ) : (
            <Trans>Review draft reply</Trans>
          )}
        </Button>
      ) : (
        <Tooltip shortcuts={["reply"]}>
          <Button
            className="h-11 min-w-0 flex-1 gap-1.5 sm:h-9 sm:flex-initial"
            onClick={onReply}
            variant="outline"
          >
            <ReplyIcon className="size-3.5 shrink-0" />
            <Trans>Reply</Trans>
          </Button>
        </Tooltip>
      )}
      {canReplyAll && (
        <Tooltip shortcuts={["replyAll"]}>
          <Button
            className="h-11 min-w-0 flex-1 gap-1.5 sm:h-9 sm:flex-initial"
            onClick={onReplyAll}
            variant="outline"
          >
            <ReplyAllIcon className="size-3.5 shrink-0" />
            <Trans>Reply all</Trans>
          </Button>
        </Tooltip>
      )}
      {!isMobile && (
        <Tooltip shortcuts={["forward"]}>
          <Button
            className="h-11 min-w-0 flex-1 gap-1.5 sm:h-9 sm:flex-initial"
            onClick={onForward}
            variant="outline"
          >
            <ForwardIcon className="size-3.5 shrink-0" />
            <Trans>Forward</Trans>
          </Button>
        </Tooltip>
      )}
    </div>
  );
}
