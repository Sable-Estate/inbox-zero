import { beforeEach, describe, expect, it, vi } from "vitest";

const forScreen = vi.hoisted(() => ({
  startWorkflowByHand: vi.fn(),
  stopWorkflow: vi.fn(),
  undoWorkflowSend: vi.fn(),
  hasWaitingMail: vi.fn(),
}));
vi.mock("@/utils/workflows/runner/for-screen", () => forScreen);
vi.mock("@/utils/workflows/drive-copy", () => ({
  copyWorkflowToDrive: vi.fn(),
  hasWorkflowCopy: vi.fn(),
  trashWorkflowCopy: vi.fn(),
}));

import {
  hasWaitingMail,
  joined,
  startWorkflowByHand,
  stopWorkflow,
  undoWorkflowSend,
} from "@/utils/workflows/joined";

beforeEach(() => vi.clearAllMocks());

describe("joined", () => {
  it("says the runner is there, so Run now and Undo show", () => {
    expect(joined.runner).toBe(true);
  });

  it("hands each call to the runner as it came", async () => {
    forScreen.startWorkflowByHand.mockResolvedValue({ runId: "r1" });
    forScreen.undoWorkflowSend.mockResolvedValue("cancelled");
    forScreen.hasWaitingMail.mockResolvedValue(true);

    expect(
      await startWorkflowByHand({ userId: "u", workflowId: "w", clickId: "c" }),
    ).toEqual({ runId: "r1" });
    await stopWorkflow({ userId: "u", workflowId: "w" });
    expect(
      await undoWorkflowSend({ userId: "u", runId: "r", stepId: "s" }),
    ).toBe("cancelled");
    expect(await hasWaitingMail({ userId: "u", workflowId: "w" })).toBe(true);

    expect(forScreen.startWorkflowByHand).toHaveBeenCalledWith({
      userId: "u",
      workflowId: "w",
      clickId: "c",
    });
    expect(forScreen.stopWorkflow).toHaveBeenCalledWith({
      userId: "u",
      workflowId: "w",
    });
  });
});
