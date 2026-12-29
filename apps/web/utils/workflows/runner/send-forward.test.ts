import { beforeEach, describe, expect, it, vi } from "vitest";

const provider = vi.hoisted(() => ({
  getMessage: vi.fn(),
  createDraft: vi.fn(),
  getDraftAttachments: vi.fn(),
}));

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
vi.mock("@/utils/email/reply-body", () => ({
  buildDraftReplyBody: vi.fn(async () => "<p>See below</p>"),
}));
vi.mock("@/utils/mcp/mailbox-budget", () => ({
  createMcpEmailProvider: vi.fn(async () => provider),
}));

import { createScopedLogger } from "@/utils/logger";
import { ImapReadRefusedError } from "@/utils/imap/errors";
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
  logger: createScopedLogger("send-forward-test"),
  modelCallsLeft: () => 10,
  markStarted: async () => {},
  workflowId: "w1",
  byHand: false,
  outgoingHash: null,
} as unknown as SendEnv;

const step: WorkflowStep = {
  id: "s0",
  do: "forward",
  instruction: "x",
  to: ["friend@example.com"],
};

const ctx = {
  steps: [step],
  outgoingHash: null,
  trigger: { source: "gmail", connectionId: "c1", itemId: "m1" },
  items: [],
  texts: {},
  draft: { subject: "Fwd: Plan", text: "See below" },
  cursor: 0,
  reports: [],
  started: [],
  modelCalls: 0,
  letters: 0,
  answered: [],
} as unknown as RunContext;

describe("prepareLetter for a forward", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    provider.getMessage.mockResolvedValue({
      id: "m1",
      threadId: "t1",
      headers: {
        subject: "Plan",
        from: "ann@example.com",
        to: "me@example.com",
      },
    });
    provider.createDraft.mockResolvedValue({ id: "d1" });
  });

  it("counts a refused read of the new draft's files as none", async () => {
    provider.getDraftAttachments.mockRejectedValue(new ImapReadRefusedError());
    const result = await prepareLetter({ step, ctx, env });
    expect(result).toMatchObject({
      ok: true,
      letter: { email: { providerDraftId: "d1", confirmedAttachments: [] } },
    });
  });

  it("lets any other failed read of the new draft's files through", async () => {
    provider.getDraftAttachments.mockRejectedValue(new Error("network down"));
    await expect(prepareLetter({ step, ctx, env })).rejects.toThrow(
      "network down",
    );
  });
});
