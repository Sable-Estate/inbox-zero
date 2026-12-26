import { describe, expect, it, vi } from "vitest";

// Runs only against a running stand-in: ENGINE_STUB_URL, ENGINE_STUB_SERVICE_KEY
// and ENGINE_STUB_CLAIM_KEY (made-up keys the stand-in was started with).
const stub = { url: process.env.ENGINE_STUB_URL };
vi.mock("@/env", () => ({
  env: {
    ENGINE_URL: process.env.ENGINE_STUB_URL,
    ENGINE_SERVICE_KEY: process.env.ENGINE_STUB_SERVICE_KEY,
    ENGINE_CLAIM_KEY: process.env.ENGINE_STUB_CLAIM_KEY,
  },
}));

import {
  claimWorkflowStep,
  confirmWorkflow,
  deleteWorkflow,
  ingest,
  reportWorkflowRun,
  saveWorkflow,
  startWorkflowRun,
} from "@/utils/engine/client";

const run = Math.random().toString(36).slice(2, 8);
const person = { personId: `wr-${run}`, orgId: `wrg-${run}` };

describe.skipIf(!stub.url)("workflow runs against the engine stand-in", () => {
  it("starts a run, claims the sending step, reports and finishes it", async () => {
    await ingest({
      person_id: person.personId,
      org_id: person.orgId,
      connection_id: `wr-conn-${run}`,
      source: "gmail",
      epoch: `e-${run}`,
      batch_id: `b-wr-${run}`,
      items: [
        {
          item_id: "email-1",
          kind: "email",
          version: 1,
          op: "upsert",
          title: `Made-up email ${run}`,
          container: { thread: "thread-1" },
          links: { provider_thread_id: "thread-1" },
        },
      ],
    });
    const made = await saveWorkflow(person, {
      name: `Runs ${run}`,
      kind: "workflow",
      trigger: { type: "hand" },
      steps: [
        { id: "s1", do: "archive", instruction: "Archive it" },
        { id: "s2", do: "send", instruction: "Mail me", to: ["me"] },
      ],
      app: "raven-elite",
      request_id: `rr-${run}`,
    });
    await confirmWorkflow(person, made.id, made.outgoing_hash as string);

    const runKey = `hand:${run}`;
    const started = await startWorkflowRun(person, made.id, {
      run_key: runKey,
      app: "raven-elite",
      by_hand: true,
    });
    expect(started).toMatchObject({ go: true, may_send: false });
    const runId = started.run_id as string;
    expect(started.steps?.map((s) => s.id)).toEqual(["s1", "s2"]);

    // The same key again is the same run, not a second one.
    const again = await startWorkflowRun(person, made.id, {
      run_key: runKey,
      app: "raven-elite",
      by_hand: true,
    });
    expect(again).toMatchObject({ go: false, repeated: true, run_id: runId });

    const claimId = `claim-${run}`;
    const claim = await claimWorkflowStep(person, runId, "s2", claimId);
    expect(claim).toMatchObject({ step_id: "s2", claim_id: claimId });
    // The same claim id gets the same answer while it lives.
    expect(await claimWorkflowStep(person, runId, "s2", claimId)).toMatchObject(
      { may_send: claim.may_send },
    );

    const reported = await reportWorkflowRun(person, runId, {
      steps: [
        { id: "s1", status: "done" },
        { id: "s2", status: "done" },
      ],
      finished: true,
    });
    expect(reported.run.finished).toBe(true);
    expect(reported.may_send).toBe(false);

    await deleteWorkflow(person, made.id);
    await expect(
      claimWorkflowStep(person, runId, "s2", `${claimId}-2`),
    ).rejects.toMatchObject({ status: 404 });
  });
});
