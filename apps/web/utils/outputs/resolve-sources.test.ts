import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import { createScopedLogger } from "@/utils/logger";
import { MailboxBusyError } from "@/utils/mcp/mailbox-budget";
import { resolveOutputSources } from "./resolve-sources";

vi.mock("@/utils/prisma");

const { listMcpEmailAccounts, createMcpEmailProvider } = vi.hoisted(() => ({
  listMcpEmailAccounts: vi.fn(),
  createMcpEmailProvider: vi.fn(),
}));
vi.mock("@/utils/mcp/account-selection", () => ({ listMcpEmailAccounts }));
vi.mock("@/utils/mcp/mailbox-budget", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/utils/mcp/mailbox-budget")>()),
  createMcpEmailProvider,
}));

const logger = createScopedLogger("test");

describe("resolveOutputSources", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    listMcpEmailAccounts.mockResolvedValue([
      { id: "ea_1", provider: "google" },
    ]);
  });

  it("resolves an email source by looking up the live subject, never trusting the caller's", async () => {
    createMcpEmailProvider.mockResolvedValue({
      getMessage: vi.fn().mockResolvedValue({
        id: "m1",
        threadId: "t1",
        subject: "Invoice #42",
      }),
    });

    const result = await resolveOutputSources({
      userId: "user_1",
      sources: [{ kind: "email", emailAccountId: "ea_1", messageId: "m1" }],
      logger,
    });

    expect(result).toEqual([
      {
        kind: "EMAIL",
        emailAccountId: "ea_1",
        messageId: "m1",
        threadId: "t1",
        conversationId: null,
        fileId: null,
        title: "Invoice #42",
        link: "/ea_1/mail?thread-id=t1",
      },
    ]);
  });

  it("resolves a chat source scoped to the user's own conversations", async () => {
    prisma.chatReadConversation.findFirst.mockResolvedValue({
      id: "conv_1",
      name: "#general",
      webUrl: "https://teams.example/conv_1",
      connection: {
        emailAccountId: "ea_1",
        provider: "TEAMS",
        providerUserId: "me",
      },
      messages: [],
    } as never);

    const result = await resolveOutputSources({
      userId: "user_1",
      sources: [{ kind: "chat", conversationId: "conv_1" }],
      logger,
    });

    expect(prisma.chatReadConversation.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: "conv_1",
          connection: { emailAccount: { userId: "user_1" } },
        },
      }),
    );
    expect(result[0]).toMatchObject({
      kind: "CHAT",
      conversationId: "conv_1",
      title: "#general",
    });
  });

  it.each([
    {
      messages: [
        { senderId: "me", senderName: "Myself" },
        { senderId: "u1", senderName: "Dana Example" },
      ],
      title: "Dana Example",
    },
    { messages: [{ senderId: "u1", senderName: null }], title: "u1" },
    { messages: [], title: "Slack" },
  ])("titles a chat without a name after its sender or provider: $title", async ({
    messages,
    title,
  }) => {
    prisma.chatReadConversation.findFirst.mockResolvedValue({
      id: "conv_1",
      name: null,
      webUrl: null,
      connection: {
        emailAccountId: "ea_1",
        provider: "SLACK",
        providerUserId: "me",
      },
      messages,
    } as never);

    const [source] = await resolveOutputSources({
      userId: "user_1",
      sources: [{ kind: "chat", conversationId: "conv_1" }],
      logger,
    });

    expect(source.title).toBe(title);
  });

  it("resolves a file source scoped to the user's own, non-deleted files", async () => {
    prisma.storageFile.findFirst.mockResolvedValue({
      id: "file_1",
      name: "Contract.pdf",
      webUrl: "https://drive.example/file_1",
      emailAccountId: "ea_1",
    } as never);

    const result = await resolveOutputSources({
      userId: "user_1",
      sources: [{ kind: "file", fileId: "file_1" }],
      logger,
    });

    expect(prisma.storageFile.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: "file_1",
          deletedAt: null,
          emailAccount: { userId: "user_1" },
        },
      }),
    );
    expect(result[0]).toMatchObject({ kind: "FILE", fileId: "file_1" });
  });

  it("throws naming the bad source and resolves nothing after it", async () => {
    createMcpEmailProvider.mockResolvedValue({
      getMessage: vi.fn().mockResolvedValue({
        id: "m1",
        threadId: "t1",
        subject: "Invoice",
      }),
    });
    prisma.storageFile.findFirst.mockResolvedValue(null);

    await expect(
      resolveOutputSources({
        userId: "user_1",
        sources: [
          { kind: "email", emailAccountId: "ea_1", messageId: "m1" },
          { kind: "file", fileId: "missing" },
        ],
        logger,
      }),
    ).rejects.toThrow("source 2 (file)");
  });

  it("fails a source for another person's email account", async () => {
    await expect(
      resolveOutputSources({
        userId: "user_1",
        sources: [
          {
            kind: "email",
            emailAccountId: "someone_elses_ea",
            messageId: "m1",
          },
        ],
        logger,
      }),
    ).rejects.toThrow("source 1 (email)");
    expect(createMcpEmailProvider).not.toHaveBeenCalled();
  });

  it.each([
    ["Gmail", new Error("Requested entity was not found.")],
    [
      "Outlook",
      Object.assign(new Error("The specified object was not found."), {
        code: "ErrorItemNotFound",
      }),
    ],
  ])("names a message that %s no longer has", async (_provider, notFound) => {
    mockMailbox(async (id) => {
      if (id === "gone") throw notFound;
      return { id, threadId: "t1", subject: "Invoice" };
    });

    await expect(resolveEmails("m1", "gone")).rejects.toThrow(
      "Can't find source 2 (email). Nothing was saved.",
    );
  });

  it.each([
    ["a busy mailbox", new MailboxBusyError(30)],
    ["an expired sign-in", new Error("No refresh token")],
    ["a network error", new Error("fetch failed")],
  ])("passes on %s as what it is", async (_name, failure) => {
    mockMailbox(async () => {
      throw failure;
    });
    await expect(resolveEmails("m1")).rejects.toBe(failure);

    createMcpEmailProvider.mockRejectedValue(failure);
    await expect(resolveEmails("m1")).rejects.toBe(failure);
  });

  it("opens a mailbox once for many sources, reads a few at a time and keeps their order", async () => {
    let running = 0;
    let mostAtOnce = 0;
    const getMessage = mockMailbox(async (id) => {
      running += 1;
      mostAtOnce = Math.max(mostAtOnce, running);
      await new Promise((resolve) => setTimeout(resolve, 1));
      running -= 1;
      return { id, threadId: `thread-${id}`, subject: id };
    });
    const ids = Array.from({ length: 20 }, (_, index) => `m${index}`);

    const result = await resolveEmails(...ids);

    expect(result.map((source) => source.messageId)).toEqual(ids);
    expect(createMcpEmailProvider).toHaveBeenCalledTimes(1);
    expect(getMessage).toHaveBeenCalledWith("m0", { format: "metadata" });
    expect(mostAtOnce).toBe(4);
  });
});

function mockMailbox(
  getMessage: (
    id: string,
  ) => Promise<{ id: string; threadId: string; subject: string }>,
) {
  const mock = vi.fn(getMessage);
  createMcpEmailProvider.mockResolvedValue({ getMessage: mock });
  return mock;
}

function resolveEmails(...messageIds: string[]) {
  return resolveOutputSources({
    userId: "user_1",
    sources: messageIds.map((messageId) => ({
      kind: "email" as const,
      emailAccountId: "ea_1",
      messageId,
    })),
    logger,
  });
}
