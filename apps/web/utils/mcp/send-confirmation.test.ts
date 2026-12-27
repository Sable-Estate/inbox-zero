import { beforeEach, describe, expect, it, vi } from "vitest";
import { SafeError } from "@/utils/error";
import prisma from "@/utils/__mocks__/prisma";
import {
  sendEmailForMcp,
  scheduleEmailForMcp,
  cancelScheduledEmailForMcp,
  listScheduledEmailsForMcp,
} from "@/utils/mcp/workflow-tools";
import { sendDraftForMcp } from "@/utils/mcp/send-draft";
import { sendMailForMcp } from "@/utils/mcp/mail-client";
import { SEND_CONFIRMATION_TTL_SECONDS } from "@/utils/mcp/send-confirmation";
import { redis } from "@/utils/redis";
import { resolveMcpEmailAccount } from "@/utils/mcp/account-selection";
import { createEmailProvider } from "@/utils/email/provider";
import {
  cancelScheduledEmail,
  findScheduledEmail,
  holdEmailForUndo,
  scheduleEmail,
} from "@/utils/scheduled-email/service";

vi.mock("server-only", () => ({}));
vi.mock("@/utils/prisma");
vi.mock("@/utils/mail", () => ({ ensureEmailSendingEnabled: vi.fn() }));
vi.mock("@/utils/email/provider");
vi.mock("@/utils/mcp/account-selection");
vi.mock("@/utils/scheduled-email/service");
vi.mock("@/env", async (importActual) => {
  const actual = await importActual<typeof import("@/env")>();
  return { env: { ...actual.env, NEXT_PUBLIC_EMAIL_SEND_ENABLED: true } };
});
vi.mock("@/utils/redis", async () => {
  const { createMemoryRedis } = await import("@/utils/__mocks__/memory-redis");
  return { redis: createMemoryRedis() };
});

const logger = {
  with: () => logger,
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
} as never;
const memory = redis as unknown as ReturnType<
  typeof import("@/utils/__mocks__/memory-redis").createMemoryRedis
>;
const accounts = {
  acc1: { id: "acc1", email: "me@example.com", provider: "google", name: null },
  acc2: {
    id: "acc2",
    email: "other@example.com",
    provider: "google",
    name: null,
  },
};
const draftId = "draft1";
let heldRows: Map<
  string,
  {
    id: string;
    status: string;
    heldForUndo: boolean;
    payload: unknown;
    sendAt: Date;
    createdAt: Date;
    error: string | null;
  }
>;
let draft: Record<string, unknown>;
let draftAttachments: Array<{ id: string; filename: string; size: number }>;
let sentMessages: unknown[];

const email = {
  userId: "u1",
  to: "alice@example.com",
  subject: "Hi",
  body: "Hello there",
  logger,
};

function pending(result: { confirmationId: string }) {
  return result.confirmationId;
}

beforeEach(() => {
  vi.clearAllMocks();
  memory.store.clear();
  memory.ttls.clear();
  heldRows = new Map();
  draft = {
    id: draftId,
    threadId: "t1",
    subject: "Draft subject",
    headers: { to: "bob@example.com", cc: "", bcc: "" },
    textPlain: "Draft body",
    textHtml: "<p>Draft body</p>",
  };
  draftAttachments = [];
  sentMessages = [];
  vi.mocked(resolveMcpEmailAccount).mockImplementation(
    (async ({ emailAccountId }: { emailAccountId?: string }) =>
      accounts[(emailAccountId as keyof typeof accounts) ?? "acc1"]) as never,
  );
  vi.mocked(createEmailProvider).mockImplementation((async () => ({
    getMessage: vi.fn(),
    getDraft: async () => draft,
    getDraftAttachments: async () => ({
      messageId: "m",
      attachments: draftAttachments,
    }),
    getSentMessages: async () => sentMessages,
  })) as never);
  vi.mocked(holdEmailForUndo).mockImplementation((async ({
    input,
    sendAt,
  }: {
    input: { clientMutationId: string };
    sendAt: Date;
  }) => {
    const existing = heldRows.get(input.clientMutationId);
    if (existing) return existing;
    const row = {
      id: `row-${heldRows.size + 1}`,
      status: "PENDING",
      heldForUndo: true,
      payload: {},
      sendAt,
      createdAt: new Date(),
      error: null,
    };
    heldRows.set(input.clientMutationId, row);
    return row;
  }) as never);
  vi.mocked(scheduleEmail).mockImplementation((async (
    _a: string,
    input: { sendAt: string; clientMutationId: string },
  ) => {
    const row = {
      id: "sched1",
      status: "PENDING",
      heldForUndo: false,
      payload: {},
      sendAt: new Date(input.sendAt),
      createdAt: new Date(),
      error: null,
      remindAt: null,
    };
    heldRows.set(input.clientMutationId, row);
    return row;
  }) as never);
  vi.mocked(findScheduledEmail).mockImplementation(
    (async (_a: string, mutationId: string) =>
      heldRows.get(mutationId) ?? null) as never,
  );
});

const tools = {
  send_email: {
    call: (extra: Record<string, unknown> = {}) =>
      sendEmailForMcp({ ...email, ...extra } as never),
    change: [
      { body: "Changed" },
      { to: "mallory@example.com" },
      { emailAccountId: "acc2" },
    ],
  },
  schedule_email: {
    call: (extra: Record<string, unknown> = {}) =>
      scheduleEmailForMcp({
        ...email,
        sendAt: "2030-02-01T10:00:00.000Z",
        ...extra,
      } as never),
    change: [
      { body: "Changed" },
      { to: "mallory@example.com" },
      { emailAccountId: "acc2" },
      { sendAt: "2030-03-01T10:00:00.000Z" },
    ],
  },
  send_draft: {
    call: (extra: Record<string, unknown> = {}) =>
      sendDraftForMcp({ userId: "u1", draftId, logger, ...extra } as never),
    change: [{ emailAccountId: "acc2" }],
  },
  send_mail: {
    call: ({ userId = "u1", ...extra }: Record<string, unknown> = {}) =>
      sendMailForMcp(
        userId as string,
        {
          emailAccountId: "acc1",
          to: email.to,
          subject: email.subject,
          body: email.body,
          ...extra,
        } as never,
        logger,
      ),
    change: [{ body: "Changed" }, { to: "mallory@example.com" }],
  },
};

const sentCount = () => heldRows.size;

describe.each([
  "send_email",
  "schedule_email",
  "send_draft",
  "send_mail",
] as const)("%s", (name) => {
  const tool = tools[name];

  it("sends nothing on the first call and returns a preview and an id", async () => {
    const result = (await tool.call()) as {
      sent: boolean;
      confirmationId: string;
      message: string;
      preview: { from: string };
    };
    expect(result.sent).toBe(false);
    expect(result.confirmationId).toBeTruthy();
    expect(result.message).toContain("Show this to the user and ask once");
    expect(result.preview.from).toBe("me@example.com");
    expect(sentCount()).toBe(0);
  });

  it("sends once with the id, and the same id used twice or in parallel sends once", async () => {
    const id = pending((await tool.call()) as never);
    const settled = await Promise.all([
      tool.call({ confirmationId: id }),
      tool.call({ confirmationId: id }),
    ]);
    expect(
      settled.filter((r) => (r as { repeat?: boolean }).repeat !== true),
    ).toHaveLength(1);
    expect(sentCount()).toBe(1);
    const again = (await tool.call({ confirmationId: id })) as {
      sent: boolean;
      status: string;
    };
    expect(again.sent).not.toBe(false);
    expect(sentCount()).toBe(1);
  });

  it.each([
    ["without", {}],
    ["with", { mutationId: "7f1c2a9e-3b4d-4c5e-8f6a-1b2c3d4e5f99" }],
  ])("gives the same answer and one mail when repeated %s a mutationId", async (_label, extra) => {
    const first = (await tool.call(extra)) as { confirmationId: string };
    const sentOnce = (await tool.call({
      ...extra,
      confirmationId: first.confirmationId,
    })) as Record<string, unknown>;
    const repeat = (await tool.call({
      ...extra,
      confirmationId: first.confirmationId,
    })) as Record<string, unknown>;
    expect(sentCount()).toBe(1);
    expect(repeat.sent).not.toBe(false);
    if (sentOnce.scheduledEmailId) expect(repeat.status).toBe(sentOnce.status);
    expect(repeat.scheduledEmailId ?? repeat.id).toBe(
      sentOnce.scheduledEmailId ?? sentOnce.id,
    );
  });

  it("a new preview of the same mail says when it was already sent", async () => {
    const first = (await tool.call()) as { confirmationId: string };
    await tool.call({ confirmationId: first.confirmationId });
    const again = (await tool.call()) as {
      sent: boolean;
      alreadySentAt?: string;
      message: string;
    };
    expect(again.sent).toBe(false);
    expect(again.alreadySentAt).toBeTruthy();
    expect(again.message).toContain("already sent");
  });

  it("answers 'sending now' and 'needs sign-in', never 'held'", async () => {
    const first = (await tool.call()) as { confirmationId: string };
    await tool.call({ confirmationId: first.confirmationId });
    const row = [...heldRows.values()][0]!;
    row.status = "PROCESSING";
    const sending = (await tool.call({
      confirmationId: first.confirmationId,
    })) as { status: string };
    expect(sending.status).toBe("sending");
    row.status = "BLOCKED_AUTH";
    const blocked = (await tool.call({
      confirmationId: first.confirmationId,
    })) as { status: string };
    expect(blocked.status).toBe("needs_sign_in");
  });

  it("sends nothing when the id has expired", async () => {
    const id = pending((await tool.call()) as never);
    expect(memory.ttls.get(`mcp-send-confirmation:u1:${id}`)).toBe(
      SEND_CONFIRMATION_TTL_SECONDS,
    );
    memory.store.clear();
    const result = (await tool.call({ confirmationId: id })) as {
      sent: boolean;
    };
    expect(result.sent).toBe(false);
    expect(sentCount()).toBe(0);
  });

  it.each(
    tool.change,
  )("sends nothing when the email changed after the preview (%o)", async (change) => {
    const id = pending((await tool.call()) as never);
    const result = (await tool.call({ ...change, confirmationId: id })) as {
      sent: boolean;
      confirmationId: string;
    };
    expect(result.sent).toBe(false);
    expect(result.confirmationId).not.toBe(id);
    expect(sentCount()).toBe(0);
    const owner = (await tool.call({ confirmationId: id })) as {
      sent: boolean;
    };
    expect(owner.sent).not.toBe(false);
    expect(sentCount()).toBe(1);
  });
});

describe("what an earlier send leaves behind", () => {
  const mutationId = "7f1c2a9e-3b4d-4c5e-8f6a-1b2c3d4e5f63";

  async function previewedAsNew(
    tool: (typeof tools)[keyof typeof tools],
    extra: Record<string, unknown> = {},
  ) {
    const again = (await tool.call(extra)) as {
      sent: boolean;
      confirmationId: string;
      alreadySentAt?: string;
      message: string;
    };
    expect(again.sent).toBe(false);
    expect(again.alreadySentAt).toBeUndefined();
    expect(again.message).not.toContain("already sent");
    // The same mail is not stuck: it can be sent on the new confirmation.
    const sent = (await tool.call({
      ...extra,
      confirmationId: again.confirmationId,
    })) as { sent: boolean };
    expect(sent.sent).not.toBe(false);
    expect(sentCount()).toBe(2);
  }

  it("is nothing to report after the held send was cancelled", async () => {
    const first = (await tools.send_email.call()) as { confirmationId: string };
    await tools.send_email.call({ confirmationId: first.confirmationId });
    expect(sentCount()).toBe(1);
    [...heldRows.values()][0]!.status = "CANCELLED";
    await previewedAsNew(tools.send_email);
  });

  it("is nothing to report after a mutationId was refused for other content", async () => {
    const first = (await tools.send_email.call({ mutationId })) as {
      confirmationId: string;
    };
    await tools.send_email.call({
      mutationId,
      confirmationId: first.confirmationId,
    });
    expect(sentCount()).toBe(1);

    const changed = { body: "Different content" };
    const preview = (await tools.send_email.call({
      ...changed,
      mutationId,
    })) as { confirmationId: string };
    vi.mocked(holdEmailForUndo).mockRejectedValueOnce(
      new SafeError("This id was already used for a different email."),
    );
    await expect(
      tools.send_email.call({
        ...changed,
        mutationId,
        confirmationId: preview.confirmationId,
      }),
    ).rejects.toThrow("different email");
    expect(sentCount()).toBe(1);
    await previewedAsNew(tools.send_email, changed);
  });

  it("is nothing to report after a send failed on a changed attachment", async () => {
    draftAttachments = [{ id: "a1", filename: "contract.pdf", size: 10 }];
    const first = (await tools.send_draft.call({ mutationId })) as {
      confirmationId: string;
    };
    await tools.send_draft.call({
      mutationId,
      confirmationId: first.confirmationId,
    });
    const row = heldRows.get(mutationId)!;
    row.status = "FAILED";
    row.error = "The attachments changed after the preview.";
    await previewedAsNew(tools.send_draft);
  });

  it("still says when a mail that went out was sent", async () => {
    const first = (await tools.send_email.call()) as { confirmationId: string };
    await tools.send_email.call({ confirmationId: first.confirmationId });
    [...heldRows.values()][0]!.status = "SENT";
    const again = (await tools.send_email.call()) as {
      alreadySentAt?: string;
      message: string;
    };
    expect(again.alreadySentAt).toBeTruthy();
    expect(again.message).toContain("already sent");
  });

  it("says an earlier send is waiting to go out while the mailbox needs a sign-in", async () => {
    const first = (await tools.send_email.call()) as { confirmationId: string };
    await tools.send_email.call({ confirmationId: first.confirmationId });
    [...heldRows.values()][0]!.status = "BLOCKED_AUTH";

    const again = (await tools.send_email.call()) as {
      sent: boolean;
      alreadySentAt?: string;
      alreadyQueuedAt?: string;
      message: string;
    };
    expect(again.sent).toBe(false);
    expect(again.alreadySentAt).toBeUndefined();
    expect(again.alreadyQueuedAt).toEqual(expect.any(String));
    expect(again.message).toContain("waiting to go out");
    expect(again.message).not.toContain("already sent");
  });

  it.each([
    ["SENT", true],
    ["PROCESSING", true],
    ["PENDING", true],
    ["PENDING", false],
  ] as const)("keeps today's note for an earlier send in state %s held %s", async (status, heldForUndo) => {
    const first = (await tools.send_email.call()) as {
      confirmationId: string;
    };
    await tools.send_email.call({ confirmationId: first.confirmationId });
    const row = [...heldRows.values()][0]!;
    row.status = status;
    row.heldForUndo = heldForUndo;

    const again = (await tools.send_email.call()) as {
      alreadySentAt?: string;
      message: string;
    };
    expect(again.alreadySentAt).toBeTruthy();
    expect(again.message).toContain("already sent at");
  });
});

describe("the marker of an email's content", () => {
  it("two previews of one email, the first confirmed and sent, the second confirmed and failing: a third preview still carries the note of the first", async () => {
    const first = (await tools.send_email.call()) as { confirmationId: string };
    await tools.send_email.call({ confirmationId: first.confirmationId });
    const second = (await tools.send_email.call()) as {
      confirmationId: string;
      alreadySentAt?: string;
    };
    expect(second.alreadySentAt).toBeTruthy();

    vi.mocked(holdEmailForUndo).mockRejectedValueOnce(
      new Error("The mailbox did not answer"),
    );
    await expect(
      tools.send_email.call({ confirmationId: second.confirmationId }),
    ).rejects.toThrow("The mailbox did not answer");
    expect(sentCount()).toBe(1);

    const third = (await tools.send_email.call()) as {
      sent: boolean;
      alreadySentAt?: string;
      message: string;
    };
    expect(third.sent).toBe(false);
    expect(third.alreadySentAt).toBe(second.alreadySentAt);
    expect(third.message).toContain("already sent");
  });

  it("a failing call leaves a newer marker of another call alone", async () => {
    let failNow: (() => void) | undefined;
    vi.mocked(holdEmailForUndo).mockImplementationOnce((async () => {
      await new Promise<void>((resolve) => {
        failNow = resolve;
      });
      throw new Error("The mailbox did not answer");
    }) as never);

    const older = (await tools.send_email.call()) as { confirmationId: string };
    const newer = (await tools.send_email.call()) as { confirmationId: string };
    const failing = tools.send_email.call({
      confirmationId: older.confirmationId,
    });
    // The failing call holds its marker while the newer one writes its own.
    await new Promise((resolve) => setTimeout(resolve, 5));
    await tools.send_email.call({ confirmationId: newer.confirmationId });
    const between = (await tools.send_email.call()) as {
      alreadySentAt?: string;
    };
    expect(between.alreadySentAt).toBeTruthy();

    failNow!();
    await expect(failing).rejects.toThrow("The mailbox did not answer");
    expect(sentCount()).toBe(1);

    const after = (await tools.send_email.call()) as {
      alreadySentAt?: string;
      message: string;
    };
    expect(after.alreadySentAt).toBe(between.alreadySentAt);
    expect(after.message).toContain("already sent");
  });
});

describe.each([
  ["schedule_email", {}],
  ["send_draft", { sendAt: "2030-02-01T10:00:00.000Z" }],
] as const)("%s for later", (name, extra) => {
  it("answers the first and the repeated call with the same fields", async () => {
    const tool = tools[name];
    const first = (await tool.call(extra)) as { confirmationId: string };
    const sentOnce = (await tool.call({
      ...extra,
      confirmationId: first.confirmationId,
    })) as Record<string, unknown>;
    const repeat = (await tool.call({
      ...extra,
      confirmationId: first.confirmationId,
    })) as Record<string, unknown>;
    expect(Object.keys(sentOnce).sort()).toEqual(Object.keys(repeat).sort());
    expect(sentCount()).toBe(1);
    expect(sentOnce).toMatchObject({
      scheduledEmailId: "sched1",
      status: "scheduled",
    });
    // The names apps already read stay, beside the ones a repeat uses.
    expect(sentOnce.id).toBe(sentOnce.scheduledEmailId);
    expect(sentOnce.sendAt).toBe(sentOnce.sendsAt);
  });
});

describe("send_email undo", () => {
  it("holds the email for the undo window and returns the row id", async () => {
    const id = pending((await tools.send_email.call()) as never);
    const result = (await tools.send_email.call({ confirmationId: id })) as {
      status: string;
      scheduledEmailId: string;
      sendsAt: string;
    };
    expect(result.status).toBe("held");
    expect(result.scheduledEmailId).toBe("row-1");
    const delay = new Date(result.sendsAt).getTime() - Date.now();
    expect(delay).toBeGreaterThan(8000);
    expect(delay).toBeLessThanOrEqual(10_000);
  });

  it("cancels with the returned id while held, and says it was already sent after", async () => {
    vi.mocked(cancelScheduledEmail).mockResolvedValueOnce(undefined);
    await expect(
      cancelScheduledEmailForMcp({ userId: "u1", id: "row-1" }),
    ).resolves.toMatchObject({ cancelled: true });
    vi.mocked(cancelScheduledEmail).mockRejectedValueOnce(
      new SafeError(
        "This email has started sending or is no longer scheduled.",
      ),
    );
    prisma.scheduledEmail.findFirst.mockResolvedValueOnce({
      status: "SENT",
    } as never);
    const late = await cancelScheduledEmailForMcp({
      userId: "u1",
      id: "row-1",
    });
    expect(late).toMatchObject({ cancelled: false });
    expect(JSON.stringify(late)).toContain("already sent");
  });
});

describe("send_draft with an attachment", () => {
  beforeEach(() => {
    draftAttachments = [{ id: "a1", filename: "contract.pdf", size: 10 }];
  });

  it("shows the attachment name and binds the id to the attachment list", async () => {
    const first = (await tools.send_draft.call()) as {
      preview: { attachments: string[] };
      confirmationId: string;
    };
    expect(first.preview.attachments).toEqual(["contract.pdf"]);
    draftAttachments = [
      ...draftAttachments,
      { id: "a2", filename: "extra.pdf", size: 5 },
    ];
    const result = (await tools.send_draft.call({
      confirmationId: first.confirmationId,
    })) as { sent: boolean };
    expect(result.sent).toBe(false);
    expect(heldRows.size).toBe(0);
  });

  it("sends the draft itself and does not send twice when the reply was lost", async () => {
    const mutationId = "7f1c2a9e-3b4d-4c5e-8f6a-1b2c3d4e5f60";
    const first = (await tools.send_draft.call({ mutationId })) as {
      confirmationId: string;
    };
    await tools.send_draft.call({
      mutationId,
      confirmationId: first.confirmationId,
    });
    expect(
      vi.mocked(holdEmailForUndo).mock.calls[0]?.[0].input.email
        .providerDraftId,
    ).toBe(draftId);

    heldRows.get(mutationId)!.status = "UNCERTAIN";
    const second = (await tools.send_draft.call({ mutationId })) as {
      confirmationId: string;
    };
    const retry = (await tools.send_draft.call({
      mutationId,
      confirmationId: second.confirmationId,
    })) as { status: string };
    expect(retry.status).toBe("uncertain");
    expect(heldRows.size).toBe(1);

    sentMessages = [
      {
        subject: "Draft subject",
        date: new Date().toISOString(),
        headers: { to: "bob@example.com" },
      },
    ];
    const third = (await tools.send_draft.call({ mutationId })) as {
      confirmationId: string;
    };
    const found = (await tools.send_draft.call({
      mutationId,
      confirmationId: third.confirmationId,
    })) as { status: string };
    expect(found.status).toBe("sent");
    expect(heldRows.size).toBe(1);
  });
});

describe("send_mail", () => {
  const mutationId = "7f1c2a9e-3b4d-4c5e-8f6a-1b2c3d4e5f61";

  it("sends nothing when called directly without a confirmation id", async () => {
    const result = (await tools.send_mail.call({ mutationId })) as {
      sent: boolean;
    };
    expect(result.sent).toBe(false);
    expect(heldRows.size).toBe(0);
  });
});

describe.each([
  "send_email",
  "send_mail",
] as const)("%s with a draft that has attachments", (name) => {
  const tool = tools[name];

  it("shows the draft's attachments in the preview", async () => {
    draftAttachments = [{ id: "a1", filename: "contract.pdf", size: 10 }];
    const result = (await tool.call({ draftId })) as {
      preview: { attachments: string[] };
    };
    expect(result.preview.attachments).toEqual(["contract.pdf"]);
  });

  it("sends nothing when an attachment was added after the preview", async () => {
    const id = pending((await tool.call({ draftId })) as never);
    draftAttachments = [{ id: "a1", filename: "contract.pdf", size: 10 }];
    const result = (await tool.call({ draftId, confirmationId: id })) as {
      sent: boolean;
    };
    expect(result.sent).toBe(false);
    expect(heldRows.size).toBe(0);
  });
});

describe("another user replaying a confirmation id", () => {
  it.each([
    "send_email",
    "schedule_email",
    "send_draft",
    "send_mail",
  ] as const)("%s sends nothing and returns a new preview", async (name) => {
    const tool = tools[name];
    const id = pending((await tool.call()) as never);
    const result = (await tool.call({
      userId: "u2",
      confirmationId: id,
    })) as { sent: boolean; confirmationId: string };
    expect(result.sent).toBe(false);
    expect(result.confirmationId).not.toBe(id);
    expect(sentCount()).toBe(0);
    const owner = (await tool.call({ confirmationId: id })) as {
      sent: boolean;
    };
    expect(owner.sent).not.toBe(false);
    expect(sentCount()).toBe(1);
  });
});

describe("send guards", () => {
  async function confirmed(
    tool: (typeof tools)[keyof typeof tools],
    extra: Record<string, unknown> = {},
  ) {
    const first = (await tool.call(extra)) as { confirmationId: string };
    return tool.call({ ...extra, confirmationId: first.confirmationId });
  }
  const heldEmail = () =>
    vi.mocked(holdEmailForUndo).mock.calls[0]![0].input.email;

  it("refuses a draft that is not found, before any preview", async () => {
    draft = null as never;
    await expect(tools.send_draft.call()).rejects.toThrow("Draft not found");
    expect(sentCount()).toBe(0);
  });

  it("refuses a draft with no recipient", async () => {
    draft = { ...draft, headers: { to: " " } };
    await expect(tools.send_draft.call()).rejects.toThrow("no recipient");
    expect(sentCount()).toBe(0);
  });

  it.each([
    "send_email",
    "schedule_email",
    "send_mail",
  ] as const)("%s refuses a wrong recipient address", async (name) => {
    await expect(tools[name].call({ to: "not-an-address" })).rejects.toThrow(
      "valid recipient",
    );
    await expect(
      tools[name].call({ to: "a@example.com", cc: "bad cc" }),
    ).rejects.toThrow("valid recipient");
    expect(sentCount()).toBe(0);
  });

  it.each([
    "to",
    "cc",
    "bcc",
  ])("send_draft refuses a draft whose %s is not an address", async (header) => {
    draft = {
      ...draft,
      headers: {
        to: "bob@example.com",
        cc: "",
        bcc: "",
        [header]: "not-an-address",
      },
    };
    await expect(tools.send_draft.call()).rejects.toThrow("valid recipient");
    expect(sentCount()).toBe(0);
  });

  it("send_draft accepts a name in front of an address and several recipients", async () => {
    const to = "Ana <ana@example.com>, bo@example.com";
    draft = { ...draft, headers: { to, cc: "", bcc: "" } };
    const result = (await tools.send_draft.call()) as {
      sent: boolean;
      preview: { to: string };
    };
    expect(result.sent).toBe(false);
    expect(result.preview.to).toBe(to);
    expect(sentCount()).toBe(0);
  });

  it("send_email keeps the reply headers of the message it answers", async () => {
    vi.mocked(createEmailProvider).mockImplementation((async () => ({
      getMessage: async () => ({
        id: "m1",
        threadId: "t9",
        headers: { "message-id": "<m1@x>", references: "<m0@x>" },
      }),
      getDraftAttachments: async () => null,
    })) as never);
    await confirmed(tools.send_email, { replyToMessageId: "m1" });
    expect(heldEmail().replyToEmail).toMatchObject({
      threadId: "t9",
      messageId: "m1",
      headerMessageId: "<m1@x>",
      references: "<m0@x>",
    });
  });

  it("escapes plain text and keeps real HTML", async () => {
    await confirmed(tools.send_email, { body: "a < b & c" });
    expect(heldEmail().messageHtml).toContain("a &lt; b &amp; c");
    vi.mocked(holdEmailForUndo).mockClear();
    await confirmed(tools.send_email, { body: "<p>Hi</p>" });
    expect(heldEmail().messageHtml).toBe("<p>Hi</p>");
  });

  it("lists a thread's scheduled emails, including a failed held send", async () => {
    prisma.scheduledEmail.findMany.mockResolvedValueOnce([
      {
        id: "s1",
        status: "FAILED",
        sendAt: new Date("2030-01-01T00:00:00Z"),
        remindAt: null,
        reminderStatus: "NONE",
        sentAt: null,
        error: "changed",
      },
    ] as never);
    const result = await listScheduledEmailsForMcp({
      userId: "u1",
      threadId: "t1",
    });
    expect(result.scheduledEmails).toEqual([
      expect.objectContaining({ id: "s1", status: "FAILED", error: "changed" }),
    ]);
    expect(
      prisma.scheduledEmail.findMany.mock.calls[0]![0]!.where,
    ).toMatchObject({ emailAccountId: "acc1", threadId: "t1" });
  });
});
