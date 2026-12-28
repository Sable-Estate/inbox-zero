import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import { clearAnsweredState } from "./clear-answered-state";
import { removeConflictingThreadStatusLabels } from "./label-helpers";
import { createTestLogger, getMockMessage } from "@/__tests__/helpers";

vi.mock("@/utils/prisma");
vi.mock("./label-helpers");

const logger = createTestLogger();
const provider = {} as never;

describe("clearAnsweredState", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(removeConflictingThreadStatusLabels).mockResolvedValue(true);
    prisma.threadTracker.findMany.mockResolvedValue([{ id: "t1" }] as never);
  });

  function run(
    message = getMockMessage({ id: "m2", threadId: "thread-1" }),
    trackerType: "NEEDS_REPLY" | "AWAITING" = "NEEDS_REPLY",
  ) {
    return clearAnsweredState({
      emailAccountId: "account-1",
      message,
      trackerType,
      provider,
      logger,
    });
  }

  it("removes only To Reply and resolves the tracker older than the mail", async () => {
    expect(await run()).toBe("cleared");

    expect(removeConflictingThreadStatusLabels).toHaveBeenCalledWith(
      expect.objectContaining({ only: "TO_REPLY", systemType: null }),
    );
    expect(prisma.threadTracker.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ["t1"] } },
      data: { resolved: true },
    });
    const where = prisma.threadTracker.findMany.mock.calls[0][0]?.where;
    expect(where).toMatchObject({
      type: "NEEDS_REPLY",
      sentAt: { lt: expect.any(Date) },
      OR: [
        { resolved: false },
        {
          resolved: true,
          followUpAppliedAt: { not: null },
          updatedAt: { lt: expect.any(Date) },
        },
      ],
    });
  });

  it("removes only Awaiting Reply for an incoming answer", async () => {
    await run(undefined, "AWAITING");

    expect(removeConflictingThreadStatusLabels).toHaveBeenCalledWith(
      expect.objectContaining({ only: "AWAITING_REPLY" }),
    );
  });

  it("makes no provider call without such a tracker", async () => {
    prisma.threadTracker.findMany.mockResolvedValue([]);

    expect(await run()).toBe("nothing");
    expect(removeConflictingThreadStatusLabels).not.toHaveBeenCalled();
  });

  it("leaves the tracker open when the removal failed", async () => {
    vi.mocked(removeConflictingThreadStatusLabels).mockResolvedValue(false);

    expect(await run()).toBe("failed");
    expect(prisma.threadTracker.updateMany).not.toHaveBeenCalled();
  });

  it.each([
    { "auto-submitted": "auto-replied" },
    {
      from: "mailer-daemon@example.com",
      "x-failed-recipients": "pat@example.com",
    },
  ])("clears nothing for automatic mail", async (headers) => {
    const message = getMockMessage({ id: "m3", threadId: "thread-1" });
    message.headers = { ...message.headers, ...headers };

    expect(await run(message)).toBe("nothing");
    expect(prisma.threadTracker.findMany).not.toHaveBeenCalled();
  });
});
