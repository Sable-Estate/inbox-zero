import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/utils/prisma", () => ({ default: {} }));
vi.mock("@/utils/engine/client", () => ({
  claimWorkflowStep: vi.fn(),
  EngineHttpError: class extends Error {},
  readWorkflow: vi.fn(),
}));
vi.mock("@/utils/ai/workflows/write", () => ({ writeMail: vi.fn() }));
vi.mock("@/utils/mcp/send-confirmation", () => ({
  describeHeldSend: vi.fn(),
  holdAiSend: vi.fn(),
}));
vi.mock("@/utils/scheduled-email/service", () => ({
  cancelHeldEmail: vi.fn(),
  findScheduledEmail: vi.fn(),
  releaseHeldEmail: vi.fn(),
}));
vi.mock("@/utils/workflows/runner/steps", () => ({
  hasModelAccess: vi.fn(async () => true),
  itemBlocks: vi.fn(async () => []),
  modelAccount: vi.fn(async () => null),
}));

import { writeMail } from "@/utils/ai/workflows/write";
import { createScopedLogger } from "@/utils/logger";
import { prepareLetter, type SendEnv } from "@/utils/workflows/runner/send";
import type { RunContext } from "@/utils/workflows/runner/state";
import type { WorkflowStep } from "@/utils/engine/workflow-types";

const mailbox = {
  connectionId: "c1",
  emailAccountId: "acc1",
  email: "me@example.com",
  provider: "google" as const,
};
const env = {
  person: {
    personId: "p1",
    userId: "u1",
    subject: { personId: "p1", orgId: "o1" },
    connections: new Map(),
    mailboxes: [mailbox],
    filter: { ownAddresses: new Set(), ownChatUserIds: new Set() },
  },
  runRowId: "row1",
  engineRunId: "run1",
  logger: createScopedLogger("send-test"),
  modelCallsLeft: () => 10,
  markStarted: async () => {},
  workflowId: "w1",
  byHand: false,
  outgoingHash: null,
} as unknown as SendEnv;

const step = (id: string, d: WorkflowStep["do"]): WorkflowStep => ({
  id,
  do: d,
  instruction: "x",
  to: ["friend@example.com"],
});

function ctxOf(steps: WorkflowStep[], over: Partial<RunContext> = {}) {
  return {
    steps,
    outgoingHash: null,
    trigger: null,
    items: [],
    texts: {},
    draft: null,
    cursor: steps.length - 1,
    reports: [],
    started: [],
    modelCalls: 0,
    letters: 0,
    answered: [],
    ...over,
  } as RunContext;
}

describe("prepareLetter after a Write step", () => {
  it.each([
    "draft",
    "ask",
  ] as const)("sends nothing when an earlier %s step made no text", async (write) => {
    const steps = [step("s0", write), step("s1", "send")];
    const result = await prepareLetter({
      step: steps[1],
      ctx: ctxOf(steps),
      env,
    });
    expect(result).toMatchObject({
      ok: false,
      result: { report: { status: "skipped", code: "nothing_to_do" } },
    });
    expect(writeMail).not.toHaveBeenCalled();
  });

  it("still writes the second letter of a run after one Write step", async () => {
    const steps = [step("s0", "draft"), step("s1", "send"), step("s2", "send")];
    const result = await prepareLetter({
      step: steps[2],
      ctx: ctxOf(steps, { texts: { s1: "The first letter." } }),
      env,
    });
    expect(result).not.toMatchObject({
      result: { report: { code: "nothing_to_do" } },
    });
  });
});
