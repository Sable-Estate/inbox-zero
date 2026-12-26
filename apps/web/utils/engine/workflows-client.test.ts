import { beforeEach, describe, expect, it, vi } from "vitest";
import { FakeEngine } from "@/__tests__/helpers/engine-fake";

vi.mock("@/env", () => ({
  env: {
    ENGINE_URL: "http://engine.invalid",
    ENGINE_SERVICE_KEY: "made-up-service-key",
    ENGINE_CLAIM_KEY: "made-up-claim-key-of-32-characters!!",
  },
}));

import {
  confirmWorkflow,
  deleteWorkflow,
  listWorkflowRuns,
  listWorkflows,
  readWorkflow,
  saveWorkflow,
  switchWorkflow,
} from "@/utils/engine/client";

const ann = { personId: "p-ann", orgId: "org-1" };
let engine: FakeEngine;

beforeEach(() => {
  engine = new FakeEngine();
  vi.stubGlobal("fetch", engine.fetch);
});

const body = {
  name: "Plan",
  kind: "workflow" as const,
  trigger: { type: "hand" as const },
  steps: [{ id: "s1", do: "find" as const, instruction: "x" }],
  app: "raven-elite",
  request_id: "r1",
};

describe("workflow calls", () => {
  it("sends the closed bodies the engine takes, and nothing else", async () => {
    const made = await saveWorkflow(ann, body);
    await switchWorkflow(ann, made.id, false);
    await listWorkflowRuns(ann, made.id);
    await listWorkflowRuns(ann, made.id, "50");
    const bodies = engine.requests.map((r) => [
      r.method,
      r.path.replace(made.id, "ID"),
      r.body,
    ]);
    expect(bodies).toEqual([
      ["POST", "/v1/workflows", body],
      ["POST", "/v1/workflows/ID/off", {}],
      ["POST", "/v1/workflows/ID/runs/list", {}],
      ["POST", "/v1/workflows/ID/runs/list", { before: "50" }],
    ]);
  });

  it("is refused for a body with one unknown field, also inside a step", async () => {
    await expect(
      saveWorkflow(ann, { ...body, extra: 1 } as never),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      saveWorkflow(ann, {
        ...body,
        steps: [{ id: "s1", do: "find", instruction: "x", extra: 1 }],
      } as never),
    ).rejects.toMatchObject({ status: 400 });
  });

  it("puts ids through encodeURIComponent", async () => {
    await expect(readWorkflow(ann, "a/b c")).rejects.toMatchObject({
      status: 404,
    });
    expect(engine.requests.at(-1)?.path).toBe("/v1/workflows/a%2Fb%20c");
  });

  it("turns errors into status and code, and says 0 for no answer", async () => {
    await expect(confirmWorkflow(ann, "nope", "h")).rejects.toMatchObject({
      status: 404,
      code: "not_found",
    });
    engine.down = 503;
    await expect(listWorkflows(ann)).rejects.toMatchObject({ status: 503 });
    engine.down = null;
    vi.stubGlobal("fetch", async () => {
      throw new TypeError("fetch failed");
    });
    await expect(deleteWorkflow(ann, "x")).rejects.toEqual(
      expect.objectContaining({ status: 0, code: "unreachable" }),
    );
  });
});
