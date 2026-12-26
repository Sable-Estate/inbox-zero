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
  confirmWorkflow,
  deleteWorkflow,
  EngineHttpError,
  ingest,
  listWorkflowRuns,
  listWorkflows,
  listWorkflowVersions,
  readWorkflow,
  readWorkflowFile,
  restoreWorkflow,
  saveWorkflow,
  shareWorkflow,
  switchWorkflow,
} from "@/utils/engine/client";

const run = Math.random().toString(36).slice(2, 8);
const owner = { personId: `wo-${run}`, orgId: `wg-${run}` };
const colleague = { personId: `wc-${run}`, orgId: `wg-${run}` };

const body = (request_id: string, name = `Plan ${run}`) => ({
  name,
  kind: "workflow" as const,
  trigger: { type: "hand" as const },
  steps: [
    { id: "s1", do: "find" as const, instruction: "Open invoices" },
    {
      id: "s2",
      do: "send" as const,
      instruction: "Mail the list",
      to: ["me"],
    },
  ],
  app: "raven-elite",
  request_id,
});

describe.skipIf(!stub.url)("workflows against the engine stand-in", () => {
  it("makes, reads, edits, restores, switches, confirms, shares, reads the file and the runs, and deletes, for two people", async () => {
    const made = await saveWorkflow(owner, body(`r1-${run}`));
    expect(made).toMatchObject({ version: 1, state: "needs_confirmation" });
    // The same request id again is the first answer, not a second version.
    expect((await saveWorkflow(owner, body(`r1-${run}`))).id).toBe(made.id);

    expect((await listWorkflows(owner)).workflows.map((w) => w.id)).toContain(
      made.id,
    );
    expect((await readWorkflow(owner, made.id)).id).toBe(made.id);

    const edited = await saveWorkflow(
      owner,
      { ...body(`r2-${run}`, `Plan 2 ${run}`), from: 1 },
      made.id,
    );
    expect(edited.version).toBe(2);
    expect(
      (await listWorkflowVersions(owner, made.id)).versions.map(
        (v) => v.version,
      ),
    ).toEqual([2, 1]);

    const restored = await restoreWorkflow(owner, made.id, {
      version: 1,
      from: 2,
    });
    expect(restored.version).toBe(3);

    const confirmed = await confirmWorkflow(
      owner,
      made.id,
      restored.outgoing_hash as string,
    );
    expect(confirmed.confirmed).toBe(true);
    expect((await switchWorkflow(owner, made.id, false)).state).toBe("off");
    expect((await switchWorkflow(owner, made.id, true)).state).toBe("ready");
    expect((await readWorkflowFile(owner, made.id)).type).toBe("text/markdown");
    expect(await listWorkflowRuns(owner, made.id)).toMatchObject({
      runs: expect.any(Array),
    });

    // The engine knows a person only after a first item, so the colleague gets
    // a made-up one first; without it every answer would be 404 or 403.
    await ingest({
      person_id: colleague.personId,
      org_id: colleague.orgId,
      connection_id: `wc-conn-${run}`,
      source: "gmail",
      epoch: `e-${run}`,
      batch_id: `b-wc-${run}`,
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

    // The colleague sees nothing until it is shared, then can read and switch
    // on but never see versions.
    await expect(readWorkflow(colleague, made.id)).rejects.toMatchObject({
      status: 404,
    });
    await shareWorkflow(owner, made.id, true);
    expect((await readWorkflow(colleague, made.id)).id).toBe(made.id);
    expect((await switchWorkflow(colleague, made.id, true)).state).not.toBe(
      "off",
    );
    await expect(
      listWorkflowVersions(colleague, made.id),
    ).rejects.toBeInstanceOf(EngineHttpError);
    await shareWorkflow(owner, made.id, false);
    await expect(readWorkflow(colleague, made.id)).rejects.toMatchObject({
      status: 404,
    });

    expect(await deleteWorkflow(owner, made.id)).toEqual({ removed: true });
    await expect(readWorkflow(owner, made.id)).rejects.toMatchObject({
      status: 404,
    });
  });
});
