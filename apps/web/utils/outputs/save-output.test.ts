import { beforeEach, describe, expect, it, vi } from "vitest";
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
    expect(call.create.sources.create).toEqual([
      { ...source, order: 0 },
      { ...source, threadId: "t2", order: 1 },
    ]);
  });
});
