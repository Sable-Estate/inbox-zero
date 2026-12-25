import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import { resolveTeamsChat } from "./resolve-teams-chat";

vi.mock("@/utils/prisma");

describe("resolveTeamsChat", () => {
  beforeEach(() => vi.clearAllMocks());

  it("finds and fills a legacy chat owned by the same person", async () => {
    prisma.chat.findUnique.mockResolvedValue(null);
    prisma.chat.findFirst.mockResolvedValue({ id: "teams-thread-1" } as never);
    prisma.chat.update.mockResolvedValue({
      id: "teams-thread-1",
      emailAccountId: "account-1",
    } as never);

    await expect(
      resolveTeamsChat({
        teamsThreadId: "hashed-id",
        threadId: "thread:1",
        emailAccountId: "account-1",
      }),
    ).resolves.toEqual({ id: "teams-thread-1", emailAccountId: "account-1" });
    expect(prisma.chat.findFirst).toHaveBeenCalledWith({
      where: {
        id: "teams-thread-1",
        emailAccountId: "account-1",
        teamsThreadId: null,
      },
      select: { id: true },
    });
    expect(prisma.chat.update).toHaveBeenCalledWith({
      where: { id: "teams-thread-1" },
      data: { teamsThreadId: "hashed-id" },
      select: { id: true, emailAccountId: true },
    });
  });

  it("does not adopt another person's legacy chat", async () => {
    prisma.chat.findUnique.mockResolvedValue(null);
    prisma.chat.findFirst.mockResolvedValue(null);

    await expect(
      resolveTeamsChat({
        teamsThreadId: "hashed-id",
        threadId: "thread-1",
        emailAccountId: "account-2",
      }),
    ).resolves.toBeNull();
    expect(prisma.chat.update).not.toHaveBeenCalled();
  });
});
