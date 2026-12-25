import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import { createMockEmailProvider } from "@/utils/__mocks__/email-provider";
import { Prisma } from "@/generated/prisma/client";
import { EmailSendOperationStatus } from "@/generated/prisma/enums";
import { createScopedLogger } from "@/utils/logger";
import { SafeError } from "@/utils/error";
import { createEmailProvider } from "@/utils/email/provider";
import { markComposeSessionSent } from "@/utils/redis/compose-session-draft";
import { executeDurableEmailSend } from "./durable-email-send";

vi.mock("server-only", () => ({}));
vi.mock("@/utils/prisma");
vi.mock("@/utils/email/provider", () => ({ createEmailProvider: vi.fn() }));
vi.mock("@/utils/redis/compose-session-draft", () => ({
  markComposeSessionSent: vi.fn(),
  getComposeSessionDraftIds: vi.fn(),
  recordComposeSessionDraft: vi.fn(),
}));

const LEASE_MS = 2 * 60 * 1000;
const EXPIRED_SIGN_IN =
  "Your Microsoft authorization has expired. Please sign out and log in again to reconnect your account.";
const hangForever = () => new Promise<never>(() => {});

const letter = {
  mutationId: "7f0c3b9e-2c1d-4d6e-9b2a-1f0e5d4c3b2a",
  queuedAt: Date.now(),
  threadId: "home-thread",
  messageIds: ["home-message"],
  email: {
    sendFrom: {
      emailAccountId: "other",
      headerMessageId: "<h@example.com>",
    },
    from: "alias@example.com",
    to: "person@example.com",
    subject: "Reply",
    messageHtml: "<p>Hello</p>",
    providerDraftId: "home-draft",
    replyToEmail: {
      threadId: "home-thread",
      messageId: "home-message",
      headerMessageId: "<h@example.com>",
    },
  },
};
const file = (n: number) => ({
  id: `f${n}`,
  filename: `a${n}.txt`,
  mimeType: "text/plain",
  size: 3,
  disposition: "attachment" as const,
  messageId: "home-draft",
  providerAttachmentId: `pa${n}`,
});

type Row = {
  id: string;
  status: string;
  payloadHash: string;
  processingStartedAt: Date;
  result: unknown;
};
let row: Row | null;

function matches(
  where: {
    id?: string;
    status?: string;
    processingStartedAt?: Date | { lte: Date };
  },
  current: Row | null,
): current is Row {
  if (!current) return false;
  if (where.id && where.id !== current.id) return false;
  if (where.status && where.status !== current.status) return false;
  const started = where.processingStartedAt;
  if (started instanceof Date)
    return started.getTime() === current.processingStartedAt.getTime();
  if (started)
    return current.processingStartedAt.getTime() <= started.lte.getTime();
  return true;
}

function installStore() {
  row = null;
  const op = prisma.emailSendOperation;
  op.findUnique.mockImplementation((async () => row && { ...row }) as never);
  op.create.mockImplementation((async ({ data }: { data: object }) => {
    if (row)
      throw new Prisma.PrismaClientKnownRequestError("duplicate", {
        code: "P2002",
        clientVersion: "test",
        meta: { target: ["emailAccountId", "clientMutationId"] },
      });
    row = {
      id: "operation",
      status: EmailSendOperationStatus.PROCESSING,
      processingStartedAt: new Date(),
      result: null,
      ...data,
    } as Row;
    return { ...row };
  }) as never);
  op.update.mockImplementation((async ({ data }: { data: object }) => {
    Object.assign(row as Row, data);
    return { ...row };
  }) as never);
  op.updateMany.mockImplementation((async ({
    where,
    data,
  }: {
    where: Parameters<typeof matches>[0];
    data: object;
  }) => {
    if (!matches(where, row)) return { count: 0 };
    Object.assign(row, data);
    return { count: 1 };
  }) as never);
  op.deleteMany.mockImplementation((async ({
    where,
  }: {
    where: Parameters<typeof matches>[0];
  }) => {
    if (!matches(where, row)) return { count: 0 };
    row = null;
    return { count: 1 };
  }) as never);
}

function installAccounts(disconnected = false) {
  prisma.emailAccount.findUnique.mockImplementation((async ({
    where,
  }: {
    where: { id: string };
  }) =>
    where.id === "home"
      ? { userId: "user" }
      : where.id === "stranger"
        ? {
            id: "stranger",
            email: "x@example.com",
            userId: "someone-else",
            account: { provider: "google", disconnectedAt: null },
          }
        : {
            id: "other",
            email: "other@example.com",
            userId: "user",
            account: {
              provider: "microsoft",
              disconnectedAt: disconnected ? new Date() : null,
            },
          }) as never);
}

let copies = 0;
function makeProviders({
  files = [file(1)],
  home = {},
  other = {},
}: {
  files?: ReturnType<typeof file>[];
  home?: object;
  other?: object;
} = {}) {
  const homeProvider = createMockEmailProvider({
    name: "microsoft",
    getDraftAttachments: vi.fn(async () => ({
      messageId: "home-draft",
      attachments: files,
    })),
    getAttachment: vi.fn(async () => ({ data: "YWJj", size: 3 })),
    getDraft: vi.fn(async (id: string) => ({ id }) as never),
    getDraftReferenceForMessage: vi.fn(
      async (id: string) => ({ id, version: "1" }) as never,
    ),
    deleteDraft: vi.fn(async () => true),
    ...home,
  } as never);
  const otherProvider = createMockEmailProvider({
    name: "microsoft",
    createDraft: vi.fn(async () => ({ id: `copy${++copies}` })),
    addDraftAttachment: vi.fn(async () => ({ attachmentId: "x" })),
    updateDraft: vi.fn(async () => undefined),
    sendDraft: vi.fn(async () => ({ messageId: "sent", threadId: "t2" })),
    sendEmailWithHtml: vi.fn(async () => ({
      messageId: "sent",
      threadId: "t2",
    })),
    deleteDraft: vi.fn(async () => true),
    ...other,
  } as never);
  vi.mocked(createEmailProvider).mockResolvedValue(otherProvider as never);
  return { home: homeProvider, other: otherProvider };
}

function run(
  home: ReturnType<typeof createMockEmailProvider>,
  input: Parameters<typeof executeDurableEmailSend>[0]["input"] = letter,
) {
  return executeDurableEmailSend({
    logger: createScopedLogger("test"),
    emailAccountId: "home",
    getEmailProvider: async () => home,
    input,
    provider: "microsoft",
  });
}

function passTime(ms: number) {
  vi.setSystemTime(new Date(Date.now() + ms));
}

// Copies made and not deleted nor sent: what would be left in the Drafts folder.
function copiesLeft(other: ReturnType<typeof createMockEmailProvider>) {
  const made = vi
    .mocked(other.createDraft)
    .mock.results.map((_, i) => `copy${copiesBase + i + 1}`);
  const deleted = vi.mocked(other.deleteDraft).mock.calls.map(([id]) => id);
  const sent = vi.mocked(other.sendDraft).mock.calls.map(([id]) => id);
  return made.filter((id) => !deleted.includes(id) && !sent.includes(id));
}
let copiesBase = 0;

describe("a letter sent from another mailbox, stop by stop", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.useFakeTimers({ toFake: ["Date"] });
    copies = 0;
    copiesBase = 0;
    installStore();
    installAccounts();
    vi.mocked(markComposeSessionSent).mockResolvedValue([]);
  });
  afterEach(() => vi.useRealTimers());

  it("stops before the copy: after the lease the retry is not sent yet and sends once", async () => {
    const { home, other } = makeProviders();
    vi.mocked(createEmailProvider).mockImplementationOnce(hangForever);
    run(home).catch(() => undefined);
    await vi.waitFor(() => expect(createEmailProvider).toHaveBeenCalled());
    vi.mocked(createEmailProvider).mockResolvedValue(other as never);
    passTime(LEASE_MS + 1000);

    expect((await run(home)).status).toBe("applied");
    expect(other.sendDraft).toHaveBeenCalledTimes(1);
    expect(copiesLeft(other)).toEqual([]);
  });

  it("stops during the upload: the first copy is deleted and one letter goes out", async () => {
    const { home, other } = makeProviders({
      files: [file(1), file(2)],
      other: { addDraftAttachment: vi.fn(hangForever) },
    });
    run(home).catch(() => undefined);
    await vi.waitFor(() => expect(other.addDraftAttachment).toHaveBeenCalled());
    vi.mocked(other.addDraftAttachment).mockResolvedValue({} as never);
    passTime(LEASE_MS + 1000);

    expect((await run(home)).status).toBe("applied");
    expect(other.deleteDraft).toHaveBeenCalledWith("copy1");
    expect(other.sendDraft).toHaveBeenCalledTimes(1);
    expect(other.sendDraft).toHaveBeenCalledWith("copy2");
    expect(copiesLeft(other)).toEqual([]);
  });

  it("stops between copy and send: not sent, copy deleted, sent once on retry", async () => {
    const { home, other } = makeProviders({
      other: { updateDraft: vi.fn(hangForever) },
    });
    run(home).catch(() => undefined);
    await vi.waitFor(() => expect(other.updateDraft).toHaveBeenCalled());
    vi.mocked(other.updateDraft).mockResolvedValue(undefined as never);
    passTime(LEASE_MS + 1000);

    expect((await run(home)).status).toBe("applied");
    expect(other.deleteDraft).toHaveBeenCalledWith("copy1");
    expect(other.sendDraft).toHaveBeenCalledTimes(1);
    expect(copiesLeft(other)).toEqual([]);
  });

  it("stops during the send: stays uncertain and nothing is sent twice", async () => {
    const { home, other } = makeProviders({
      other: { sendDraft: vi.fn(hangForever) },
    });
    run(home).catch(() => undefined);
    await vi.waitFor(() => expect(other.sendDraft).toHaveBeenCalled());
    passTime(LEASE_MS + 1000);

    expect((await run(home)).status).toBe("uncertain");
    expect(other.sendDraft).toHaveBeenCalledTimes(1);
    expect(other.deleteDraft).not.toHaveBeenCalled();
  });

  it("stops after the send, before the row is marked sent: uncertain, one send", async () => {
    const { home, other } = makeProviders();
    prisma.emailSendOperation.update.mockRejectedValueOnce(new Error("db"));

    expect((await run(home)).status).toBe("uncertain");
    passTime(LEASE_MS + 1000);
    expect((await run(home)).status).toBe("uncertain");
    expect(other.sendDraft).toHaveBeenCalledTimes(1);
  });

  it("stops during cleaning: a repeat only cleans, nothing is sent again", async () => {
    const { home, other } = makeProviders();
    vi.mocked(home.deleteDraft).mockRejectedValue(new Error("busy"));
    expect((await run(home)).status).toBe("applied");

    vi.mocked(home.deleteDraft).mockResolvedValue(true);
    expect((await run(home)).status).toBe("already_applied");
    expect(home.deleteDraft).toHaveBeenLastCalledWith("home-draft", "1");
    expect(other.sendDraft).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["503", Object.assign(new Error("Service Unavailable"), { status: 503 })],
    ["a timeout", new Error("timeout")],
  ])("updateDraft on the copy fails with %s: not sent, no copy left, can be sent again", async (_, failure) => {
    const { home, other } = makeProviders({
      other: { updateDraft: vi.fn().mockRejectedValueOnce(failure) },
    });

    const first = await run(home);
    expect(first.status).not.toBe("uncertain");
    expect(other.sendDraft).not.toHaveBeenCalled();
    expect(other.deleteDraft).toHaveBeenCalledWith("copy1");
    expect(row).toBeNull();

    expect((await run(home)).status).toBe("applied");
    expect(other.sendDraft).toHaveBeenCalledTimes(1);
  });

  it("two workers at the same moment send once", async () => {
    const { home, other } = makeProviders();
    const outcomes = await Promise.all([run(home), run(home)]);

    expect(outcomes.map((o) => o.status).sort()).toEqual(["applied", "retry"]);
    expect(other.sendDraft).toHaveBeenCalledTimes(1);
  });

  it("a copy slower than the lease that keeps renewing is not taken over", async () => {
    let second: ReturnType<typeof run> | undefined;
    const { home, other } = makeProviders({
      files: [file(1), file(2), file(3)],
      other: {
        addDraftAttachment: vi.fn(async () => {
          passTime(LEASE_MS * 0.7);
          if (vi.mocked(other.addDraftAttachment).mock.calls.length === 3)
            second = run(home);
          return {};
        }),
      },
    });

    expect((await run(home)).status).toBe("applied");
    expect((await second) as { status: string }).toEqual({ status: "retry" });
    expect(other.sendDraft).toHaveBeenCalledTimes(1);
    expect(other.createDraft).toHaveBeenCalledTimes(1);
  });

  it("a stalled copy is taken over by a second call; only the second sends", async () => {
    let release: () => void = () => {};
    const { home, other } = makeProviders({
      files: [file(1), file(2)],
      other: {
        addDraftAttachment: vi.fn(
          () =>
            new Promise((resolve) => {
              release = () => resolve({});
            }),
        ),
      },
    });
    const first = run(home);
    await vi.waitFor(() => expect(other.addDraftAttachment).toHaveBeenCalled());
    const stalled = release;
    vi.mocked(other.addDraftAttachment).mockResolvedValue({} as never);
    passTime(LEASE_MS + 1000);

    expect((await run(home)).status).toBe("applied");
    stalled();
    expect((await first).status).toBe("retry");

    expect(other.sendDraft).toHaveBeenCalledTimes(1);
    expect(other.sendDraft).toHaveBeenCalledWith("copy2");
    expect(copiesLeft(other)).toEqual([]);
  });

  it("a text reply with a saved draft makes no copy", async () => {
    const { home, other } = makeProviders({ files: [] });

    expect((await run(home)).status).toBe("applied");
    expect(other.createDraft).not.toHaveBeenCalled();
    expect(other.sendDraft).not.toHaveBeenCalled();
    expect(other.sendEmailWithHtml).toHaveBeenCalledTimes(1);
    expect(home.deleteDraft).toHaveBeenCalledWith("home-draft", "1");
  });

  it("the first deletion fails, the second still runs", async () => {
    vi.mocked(markComposeSessionSent).mockResolvedValue(["session-draft"]);
    const { home } = makeProviders({
      files: [],
      home: {
        getDraft: vi.fn(async (id: string) => {
          if (id === "session-draft") throw new Error("busy");
          return { id } as never;
        }),
      },
    });

    const outcome = await run(home, {
      ...letter,
      email: { ...letter.email, replacesDraftOfSession: "s1" },
    } as never);

    expect(outcome.status).toBe("applied");
    expect(home.deleteDraft).toHaveBeenCalledWith("home-draft", "1");
  }, 15_000);

  it("an expired Microsoft sign-in of the chosen mailbox names that address", async () => {
    const { home } = makeProviders({
      files: [],
      other: {
        sendEmailWithHtml: vi
          .fn()
          .mockRejectedValue(new SafeError(EXPIRED_SIGN_IN)),
      },
    });
    expect(await run(home)).toEqual({
      status: "rejected",
      error: "Sign in to other@example.com again to send from it.",
    });
  });

  it("an expired Microsoft sign-in of home keeps today's answer", async () => {
    const { home } = makeProviders({
      home: {
        getDraftAttachments: vi
          .fn()
          .mockRejectedValue(new SafeError(EXPIRED_SIGN_IN)),
      },
    });
    const outcome = await run(home);
    expect(outcome).not.toEqual({
      status: "rejected",
      error: "Sign in to other@example.com again to send from it.",
    });
    expect(outcome.status).toBe("rejected");
  });

  it("a letter without sendFrom makes the same provider calls as before", async () => {
    const { home, other } = makeProviders();
    vi.mocked(createEmailProvider).mockClear();
    const plain = {
      ...letter,
      email: {
        ...letter.email,
        sendFrom: undefined,
        providerDraftId: undefined,
      },
    };
    vi.mocked(home.sendEmailWithHtml).mockResolvedValue({
      messageId: "m",
      threadId: "t",
    });

    expect((await run(home, plain as never)).status).toBe("applied");
    expect(home.sendEmailWithHtml).toHaveBeenCalledTimes(1);
    expect(createEmailProvider).not.toHaveBeenCalled();
    expect(other.createDraft).not.toHaveBeenCalled();
    expect(home.getDraftAttachments).not.toHaveBeenCalled();
    expect(row?.result).toEqual({ messageId: "m", threadId: "t" });
  });

  it("sendFrom equal to home is ignored", async () => {
    const { home, other } = makeProviders({ files: [] });
    vi.mocked(home.sendEmailWithHtml).mockResolvedValue({
      messageId: "m",
      threadId: "t",
    });
    const same = {
      ...letter,
      email: {
        ...letter.email,
        sendFrom: { emailAccountId: "home" },
        providerDraftId: undefined,
      },
    };
    expect((await run(home, same as never)).status).toBe("applied");
    expect(home.sendEmailWithHtml).toHaveBeenCalledTimes(1);
    expect(other.sendEmailWithHtml).not.toHaveBeenCalled();
  });

  it("carries the alias, the conversation headers and the files to the chosen mailbox", async () => {
    const { home, other } = makeProviders();

    expect((await run(home)).status).toBe("applied");
    expect(createEmailProvider).toHaveBeenCalledWith(
      expect.objectContaining({ emailAccountId: "other" }),
    );
    expect(other.createDraft).toHaveBeenCalledWith(
      expect.objectContaining({
        from: "alias@example.com",
        replyHeaders: { headerMessageId: "<h@example.com>" },
      }),
    );
    expect(other.addDraftAttachment).toHaveBeenCalledTimes(1);
    expect(other.sendDraft).toHaveBeenCalledWith("copy1");
    expect(home.sendDraft).not.toHaveBeenCalled();
    expect(home.deleteDraft).toHaveBeenCalledWith("home-draft", "1");
  });

  it("sendFrom is part of the intent hash", async () => {
    const { home } = makeProviders({ files: [] });
    await run(home);
    const first = row?.payloadHash;
    installStore();
    await run(home, {
      ...letter,
      email: { ...letter.email, sendFrom: undefined },
    } as never);
    expect(row?.payloadHash).not.toBe(first);
  });

  it("refuses another user's mailbox and sends nothing", async () => {
    const { home, other } = makeProviders();
    const outcome = await run(home, {
      ...letter,
      email: { ...letter.email, sendFrom: { emailAccountId: "stranger" } },
    });
    expect(outcome.status).toBe("rejected");
    expect(other.sendEmailWithHtml).not.toHaveBeenCalled();
    expect(other.createDraft).not.toHaveBeenCalled();
    expect(row).toBeNull();
  });

  it("a letter without files is sent as a new message with the headers only", async () => {
    const { home, other } = makeProviders({ files: [] });
    await run(home);
    const sent = vi.mocked(other.sendEmailWithHtml).mock.calls[0][0];
    expect(sent.replyToEmail).toEqual({ headerMessageId: "<h@example.com>" });
    expect(sent.sendFrom).toBeUndefined();
    expect(sent.providerDraftId).toBeUndefined();
  });

  it("a missing home draft is refused, nothing is copied or sent", async () => {
    const { home, other } = makeProviders({
      home: { getDraftAttachments: vi.fn(async () => null) },
    });
    expect((await run(home)).status).toBe("rejected");
    expect(other.createDraft).not.toHaveBeenCalled();
    expect(other.sendEmailWithHtml).not.toHaveBeenCalled();
  });

  it("a rate limit deletes the copy and the row, then the retry sends", async () => {
    const { home, other } = makeProviders({
      other: {
        sendDraft: vi
          .fn()
          .mockRejectedValueOnce(
            Object.assign(new Error("Too Many Requests"), { statusCode: 429 }),
          )
          .mockResolvedValue({ messageId: "sent", threadId: "t2" }),
      },
    });
    expect((await run(home)).status).toBe("retry");
    expect(other.deleteDraft).toHaveBeenCalledWith("copy1");
    expect(row).toBeNull();
  });

  it("a mailbox known to be signed out is rejected with the sign-in line", async () => {
    installAccounts(true);
    const { home, other } = makeProviders();
    expect(await run(home)).toEqual({
      status: "rejected",
      error: "Sign in to other@example.com again to send from it.",
    });
    expect(other.createDraft).not.toHaveBeenCalled();
  });

  it("an invalid grant at send is rejected for the chosen mailbox, not blocked_auth", async () => {
    const { home } = makeProviders({
      files: [],
      other: {
        sendEmailWithHtml: vi
          .fn()
          .mockRejectedValue(new Error("invalid_grant")),
      },
    });
    expect(await run(home)).toEqual({
      status: "rejected",
      error: "Sign in to other@example.com again to send from it.",
    });
  });

  it("a mailbox error from the copy keeps its message", async () => {
    const { home } = makeProviders({
      other: {
        createDraft: vi.fn().mockRejectedValue(new SafeError("Mailbox full")),
      },
    });
    expect(await run(home)).toEqual({
      status: "rejected",
      error: "Mailbox full",
    });
  });

  it("a forward with sendFrom is refused before anything happens", async () => {
    const { home, other } = makeProviders();
    const outcome = await run(home, {
      ...letter,
      email: {
        ...letter.email,
        replyToEmail: { ...letter.email.replyToEmail, forwardedMessageId: "m" },
      },
    } as never);
    expect(outcome.status).toBe("rejected");
    expect(other.createDraft).not.toHaveBeenCalled();
    expect(row).toBeNull();
  });
});
