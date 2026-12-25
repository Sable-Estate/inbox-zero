import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import { createScopedLogger } from "@/utils/logger";
import { resolveOutputSources } from "./resolve-sources";

vi.mock("@/utils/prisma");

const { resolveMcpEmailAccount } = vi.hoisted(() => ({
  resolveMcpEmailAccount: vi.fn(),
}));
vi.mock("@/utils/mcp/account-selection", () => ({ resolveMcpEmailAccount }));

const { createMcpEmailProvider } = vi.hoisted(() => ({
  createMcpEmailProvider: vi.fn(),
}));
vi.mock("@/utils/mcp/mailbox-budget", () => ({ createMcpEmailProvider }));

const logger = createScopedLogger("test");

describe("resolveOutputSources", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("resolves an email source by looking up the live subject, never trusting the caller's", async () => {
    resolveMcpEmailAccount.mockResolvedValue({
      id: "ea_1",
      provider: "google",
    });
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
      connection: { emailAccountId: "ea_1" },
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
    resolveMcpEmailAccount.mockResolvedValue({
      id: "ea_1",
      provider: "google",
    });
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
    resolveMcpEmailAccount.mockRejectedValue(
      new Error("Email account not found for the authenticated user."),
    );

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
  });
});
