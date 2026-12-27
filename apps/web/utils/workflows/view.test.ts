import { describe, expect, it } from "vitest";
import type { WorkflowRun } from "@/utils/engine/workflow-types";
import { summarizeRun, toRunView } from "@/utils/workflows/view";

function runOf(over: Partial<WorkflowRun> = {}): WorkflowRun {
  return {
    id: "r1",
    workflow_id: "w1",
    version: 1,
    app: "raven-elite",
    by_hand: true,
    created_at: "2026-12-20T08:00:00.000Z",
    steps: [
      { id: "s1", do: "find", instruction: "find" },
      { id: "s2", do: "draft", instruction: "write" },
      { id: "s3", do: "send", instruction: "send", to: ["me"] },
    ],
    reports: [],
    finished: true,
    step_states: [],
    ...over,
  };
}

describe("summarizeRun", () => {
  it("says a step that waits for the OK needs it", () => {
    const summary = summarizeRun(
      runOf({
        reports: [
          { id: "s1", status: "done", item_ids: ["a"] },
          { id: "s2", status: "skipped", code: "not_reached" },
          { id: "s3", status: "skipped", code: "needs_confirmation" },
        ],
      }),
    );
    expect(summary.state).toBe("needs_ok");
  });

  it("says nothing to do when every step found or did nothing", () => {
    const summary = summarizeRun(
      runOf({
        reports: [
          { id: "s1", status: "done", item_ids: [] },
          { id: "s2", status: "skipped", code: "nothing_to_do" },
          { id: "s3", status: "skipped", code: "not_reached" },
        ],
      }),
    );
    expect(summary.state).toBe("nothing");
  });

  it("says done only when a step did something", () => {
    const summary = summarizeRun(
      runOf({
        reports: [
          { id: "s1", status: "done", item_ids: ["a"] },
          { id: "s2", status: "skipped", code: "nothing_to_do" },
        ],
      }),
    );
    expect(summary.state).toBe("done");
  });

  it("does not call a run done when the step was skipped for another reason", () => {
    const summary = summarizeRun(
      runOf({
        reports: [{ id: "s1", status: "skipped", code: "daily_limit" }],
      }),
    );
    expect(summary).toMatchObject({ state: "problem", code: "daily_limit" });
  });

  it("does not hide a send that did not happen behind a step that was done", () => {
    const summary = summarizeRun(
      runOf({
        reports: [
          { id: "s1", status: "done", item_ids: ["a"] },
          { id: "s2", status: "done" },
          { id: "s3", status: "skipped", code: "daily_limit" },
        ],
      }),
    );
    expect(summary).toMatchObject({ state: "problem", code: "daily_limit" });
  });

  it("is the same words for the page as for the list", () => {
    const run = runOf({
      reports: [{ id: "s3", status: "skipped", code: "needs_confirmation" }],
    });
    expect(toRunView(run).summary).toEqual(summarizeRun(run));
  });

  it("carries how many a Find step found", () => {
    const view = toRunView(
      runOf({ reports: [{ id: "s1", status: "done", item_ids: ["a", "b"] }] }),
    );
    expect(view.steps[0].found).toBe(2);
    expect(view.steps[1].found).toBeNull();
  });
});
