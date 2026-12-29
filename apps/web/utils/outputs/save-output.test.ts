import { beforeEach, describe, expect, it, vi } from "vitest";
import { Prisma } from "@/generated/prisma/client";
import prisma from "@/utils/__mocks__/prisma";
import { saveOutput } from "./save-output";

vi.mock("@/utils/prisma");

const source = {
  kind: "EMAIL" as const,
  emailAccountId: "ea_1",
  messageId: "m1",
  threadId: "t1",
  conversationId: null,
  fileId: null,
  title: "Invoice #42",
  link: "/ea_1/mail?thread-id=t1",
};

describe("saveOutput", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("upserts on the per-user requestKey, un-deleting and replacing sources on update", async () => {
    prisma.savedOutput.upsert.mockResolvedValue({ id: "out_1" } as never);

    const result = await saveOutput({
      userId: "user_1",
      requestKey: "msg_1",
      title: "Weekly summary",
      text: "Here is the summary.",
      appName: null,
      madeAt: new Date("2026-01-01T00:00:00.000Z"),
      sources: [source],
    });

    expect(result.id).toBe("out_1");
    expect(prisma.savedOutput.upsert).toHaveBeenCalledWith({
      where: { userId_requestKey: { userId: "user_1", requestKey: "msg_1" } },
      create: {
        userId: "user_1",
        requestKey: "msg_1",
        title: "Weekly summary",
        text: "Here is the summary.",
        appName: null,
        madeAt: new Date("2026-01-01T00:00:00.000Z"),
        sources: { create: [{ ...source, order: 0 }] },
      },
      update: {
        title: "Weekly summary",
        text: "Here is the summary.",
        appName: null,
        madeAt: new Date("2026-01-01T00:00:00.000Z"),
        deletedAt: null,
        sources: { deleteMany: {}, create: [{ ...source, order: 0 }] },
      },
      select: { id: true },
    });
  });

  it("leaves a deleted output deleted when a retry saves it again with restore off", async () => {
    prisma.savedOutput.upsert.mockResolvedValue({ id: "out_1" } as never);
    await saveOutput({
      userId: "user_1",
      requestKey: "workflow:run1:s1",
      title: "T",
      text: "Text",
      appName: "Workflow",
      madeAt: new Date("2026-01-01T00:00:00.000Z"),
      sources: [],
      restore: false,
    });
    const { update } = prisma.savedOutput.upsert.mock.calls[0][0];
    expect(update).not.toHaveProperty("deletedAt");
  });

  it("numbers sources by their given order", async () => {
    prisma.savedOutput.upsert.mockResolvedValue({ id: "out_2" } as never);

    await saveOutput({
      userId: "user_1",
      requestKey: "msg_2",
      title: "T",
      text: "X",
      appName: "Some App",
      madeAt: new Date("2026-01-01T00:00:00.000Z"),
      sources: [source, { ...source, threadId: "t2" }],
    });

    const call = prisma.savedOutput.upsert.mock.calls[0][0];
    expect(call.create.sources?.create).toEqual([
      { ...source, order: 0 },
      { ...source, threadId: "t2", order: 1 },
    ]);
  });

  it("falls back to an update when a concurrent save wins the unique requestKey race", async () => {
    prisma.savedOutput.upsert.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError("duplicate", {
        clientVersion: "test",
        code: "P2002",
        meta: { target: ["userId", "requestKey"] },
      }),
    );
    prisma.savedOutput.update.mockResolvedValue({ id: "out_1" } as never);

    const result = await saveOutput({
      userId: "user_1",
      requestKey: "same-request",
      title: "T",
      text: "X",
      appName: null,
      madeAt: new Date("2026-01-01T00:00:00.000Z"),
      sources: [],
    });

    expect(result.id).toBe("out_1");
    expect(prisma.savedOutput.update).toHaveBeenCalledWith({
      where: {
        userId_requestKey: { userId: "user_1", requestKey: "same-request" },
      },
      data: {
        title: "T",
        text: "X",
        appName: null,
        madeAt: new Date("2026-01-01T00:00:00.000Z"),
        deletedAt: null,
        sources: { deleteMany: {}, create: [] },
      },
      select: { id: true },
    });
  });

  it("re-throws an error unrelated to the requestKey race", async () => {
    prisma.savedOutput.upsert.mockRejectedValue(new Error("db is down"));

    await expect(
      saveOutput({
        userId: "user_1",
        requestKey: "req",
        title: "T",
        text: "X",
        appName: null,
        madeAt: new Date(),
        sources: [],
      }),
    ).rejects.toThrow("db is down");
    expect(prisma.savedOutput.update).not.toHaveBeenCalled();
  });
});
