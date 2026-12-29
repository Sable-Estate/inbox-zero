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
  EngineHttpError,
  listWorkflowVersions,
  listWorkflows,
  readWorkflow,
  readWorkflowFile,
  saveWorkflow,
} from "@/utils/engine/client";

const run = Math.random().toString(36).slice(2, 8);
const person = { personId: `wp-${run}`, orgId: `wo-${run}` };
const other = { personId: `wp2-${run}`, orgId: `wo-${run}` };

const body = (name: string, requestId: string) => ({
  name,
  kind: "workflow" as const,
  trigger: { type: "hand" as const },
  steps: [{ id: "a", do: "find" as const, instruction: "Find something." }],
  app: "Test AI app",
  request_id: requestId,
});

describe.skipIf(!stub.url)(
  "saved workflows against the engine stand-in",
  () => {
    it("save, change, list, read, versions and file for two people", async () => {
      const first = await saveWorkflow(
        person,
        body(`Plan ${run}`, `r1-${run}`),
      );
      expect(first.version).toBe(1);

      // The same request id gives the first answer again.
      const again = await saveWorkflow(
        person,
        body(`Plan ${run}`, `r1-${run}`),
      );
      expect(again.id).toBe(first.id);
      expect(again.version).toBe(1);

      const second = await saveWorkflow(
        person,
        { ...body(`Plan ${run} b`, `r2-${run}`), from: 1 },
        first.id,
      );
      expect(second.version).toBe(2);

      const listed = await listWorkflows(person);
      expect(listed.workflows.map((w) => w.id)).toContain(first.id);
      expect((await readWorkflow(person, first.id)).version).toBe(2);
      expect((await listWorkflowVersions(person, first.id)).count).toBe(2);
      const file = await readWorkflowFile(person, first.id);
      expect(file.type).toBe("text/markdown");
      expect(file.version).toBe(2);

      // Another person sees none of it and cannot change it.
      await saveWorkflow(other, body(`Other ${run}`, `r3-${run}`));
      expect(
        (await listWorkflows(other)).workflows.map((w) => w.id),
      ).not.toContain(first.id);
      for (const attempt of [
        () => readWorkflow(other, first.id),
        () => listWorkflowVersions(other, first.id),
        () => readWorkflowFile(other, first.id),
        () =>
          saveWorkflow(
            other,
            { ...body("Hijack", `r4-${run}`), from: 2 },
            first.id,
          ),
      ])
        await expect(attempt()).rejects.toMatchObject({
          status: 404,
          code: "not_found",
        });

      // An old version is a conflict.
      await expect(
        saveWorkflow(
          person,
          { ...body("Late", `r5-${run}`), from: 1 },
          first.id,
        ),
      ).rejects.toBeInstanceOf(EngineHttpError);
    });
  },
);
