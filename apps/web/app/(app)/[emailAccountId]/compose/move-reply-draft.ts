type MoveResult =
  | {
      data?: { targetDraftId: string | null; failedAttachments: string[] };
    }
  | undefined;

type MoveOutcome<Content> =
  | { status: "stay"; reason: "failed" }
  | { status: "stay"; reason: "files"; failedAttachments: string[] }
  | {
      status: "moved";
      targetDraftId?: string;
      hadFiles: boolean;
      content: Content;
    };

/**
 * Moves a reply's mailbox draft to the chosen mailbox. A save under way ends
 * first and the letter is read afterwards, so the move carries what was last
 * saved. Only when the new draft holds everything does the letter know the new
 * draft alone; its copy for the first mailbox is cleared then.
 *
 * Autosave is resumed on every path that stays: a stopAutosave or
 * waitForSaves that throws, or no content to move, resumes it and reports
 * `{ status: "stay", reason: "failed" }` instead of raising.
 */
export async function moveReplyDraft<Content>({
  stopAutosave,
  waitForSaves,
  resumeAutosave,
  readDraftId,
  readContent,
  hasFiles,
  move,
  clearFirstMailboxCopy,
}: {
  stopAutosave: () => Promise<unknown>;
  waitForSaves: () => Promise<unknown>;
  resumeAutosave: () => void;
  readDraftId: () => string | undefined;
  readContent: () => Content | undefined;
  hasFiles: () => boolean;
  move: (args: { draftId: string; content: Content }) => Promise<MoveResult>;
  clearFirstMailboxCopy: () => Promise<unknown>;
}): Promise<MoveOutcome<Content>> {
  try {
    await stopAutosave();
    await waitForSaves();
  } catch {
    resumeAutosave();
    return { status: "stay", reason: "failed" };
  }
  const content = readContent();
  const draftId = readDraftId();
  if (!content) {
    resumeAutosave();
    return { status: "stay", reason: "failed" };
  }
  if (!draftId) return { status: "moved", hadFiles: false, content };
  const moved = await move({ draftId, content }).catch(() => undefined);
  if (!moved?.data) {
    resumeAutosave();
    return { status: "stay", reason: "failed" };
  }
  if (moved.data.failedAttachments.length || !moved.data.targetDraftId) {
    resumeAutosave();
    return {
      status: "stay",
      reason: "files",
      failedAttachments: moved.data.failedAttachments,
    };
  }
  await clearFirstMailboxCopy().catch(() => {});
  return {
    status: "moved",
    targetDraftId: moved.data.targetDraftId,
    hadFiles: hasFiles(),
    content,
  };
}
