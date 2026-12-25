import { describe, expect, it, vi } from "vitest";
import { moveReplyDraft } from "./move-reply-draft";

function setup(
  moveResult: unknown = {
    data: { targetDraftId: "new", failedAttachments: [] },
  },
) {
  const log: string[] = [];
  let saveDone = false;
  const deps = {
    stopAutosave: vi.fn(async () => {
      log.push("stop");
    }),
    waitForSaves: vi.fn(async () => {
      await Promise.resolve();
      saveDone = true;
      log.push("saves settled");
    }),
    resumeAutosave: vi.fn(),
    readDraftId: vi.fn(() => (saveDone ? "saved-draft" : "stale-draft")),
    readContent: vi.fn(() => ({ text: "hi" })),
    hasFiles: vi.fn(() => true),
    move: vi.fn(async (_: { draftId: string; content: unknown }) => {
      log.push("move");
      return moveResult as never;
    }),
    clearFirstMailboxCopy: vi.fn(async () => {
      log.push("clear first copy");
    }),
  };
  return { deps, log };
}

describe("moveReplyDraft", () => {
  it("waits for a save under way and moves the draft that save left", async () => {
    const { deps, log } = setup();
    const result = await moveReplyDraft(deps);
    expect(log).toEqual(["stop", "saves settled", "move", "clear first copy"]);
    expect(deps.move).toHaveBeenCalledWith({
      draftId: "saved-draft",
      content: { text: "hi" },
    });
    expect(result).toMatchObject({
      status: "moved",
      targetDraftId: "new",
      hadFiles: true,
    });
  });

  it("a change that fails leaves the old sender and its copy", async () => {
    const { deps } = setup({
      data: { targetDraftId: null, failedAttachments: ["b.pdf"] },
    });
    const result = await moveReplyDraft(deps);
    expect(result).toEqual({
      status: "stay",
      reason: "files",
      failedAttachments: ["b.pdf"],
    });
    expect(deps.clearFirstMailboxCopy).not.toHaveBeenCalled();
    expect(deps.resumeAutosave).toHaveBeenCalled();
  });

  it("an action that errors also stays", async () => {
    const { deps } = setup(null);
    expect(await moveReplyDraft(deps)).toEqual({
      status: "stay",
      reason: "failed",
    });
    expect(deps.clearFirstMailboxCopy).not.toHaveBeenCalled();
  });

  it("a reply without a mailbox draft changes sender without a move", async () => {
    const { deps } = setup();
    deps.readDraftId.mockReturnValue(undefined as never);
    const result = await moveReplyDraft(deps);
    expect(deps.move).not.toHaveBeenCalled();
    expect(result.status).toBe("moved");
  });

  it("no content after the saves settle resumes autosave and stays", async () => {
    const { deps } = setup();
    deps.readContent.mockReturnValue(undefined as never);
    const result = await moveReplyDraft(deps);
    expect(result).toEqual({ status: "stay", reason: "failed" });
    expect(deps.resumeAutosave).toHaveBeenCalled();
    expect(deps.move).not.toHaveBeenCalled();
  });

  it("a stopAutosave that throws resumes autosave and stays, without raising", async () => {
    const { deps } = setup();
    deps.stopAutosave.mockRejectedValueOnce(new Error("stop failed"));
    const result = await moveReplyDraft(deps);
    expect(result).toEqual({ status: "stay", reason: "failed" });
    expect(deps.resumeAutosave).toHaveBeenCalled();
    expect(deps.move).not.toHaveBeenCalled();
  });

  it("a waitForSaves that throws resumes autosave and stays, without raising", async () => {
    const { deps } = setup();
    deps.waitForSaves.mockRejectedValueOnce(new Error("wait failed"));
    const result = await moveReplyDraft(deps);
    expect(result).toEqual({ status: "stay", reason: "failed" });
    expect(deps.resumeAutosave).toHaveBeenCalled();
    expect(deps.move).not.toHaveBeenCalled();
  });
});
