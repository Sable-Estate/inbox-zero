import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";

vi.mock("server-only", () => ({}));
vi.mock("@/utils/prisma");

import { indexFreshness } from "./freshness";

const NOW = new Date("2026-03-15T12:00:00.000Z");
const MINUTE = 60 * 1000;

function reader(overrides: Record<string, unknown> = {}) {
  return {
    connectionId: "c1",
    tries: 0,
    nextReadAt: new Date(NOW.getTime() + 2 * MINUTE),
    catchupDone: true,
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  prisma.engineConnection.findMany.mockResolvedValue([{ id: "c1" }] as never);
  prisma.engineOutbox.findFirst.mockResolvedValue(null);
});

describe("indexFreshness", () => {
  it("a quiet mailbox is not called behind", async () => {
    prisma.engineMailReader.findUnique.mockResolvedValue(reader() as never);

    const result = await indexFreshness("user_1", NOW);

    expect(result).toEqual({ behind: false, through: null, catchingUp: false });
  });

  it("a reader whose next read is long past is behind", async () => {
    prisma.engineMailReader.findUnique.mockResolvedValue(
      reader({ nextReadAt: new Date(NOW.getTime() - 20 * MINUTE) }) as never,
    );

    const result = await indexFreshness("user_1", NOW);

    expect(result.behind).toBe(true);
    expect(result.through).toBe(
      new Date(NOW.getTime() - 20 * MINUTE).toISOString(),
    );
  });

  it("a reader failing for hours is behind by its oldest waiting batch", async () => {
    prisma.engineMailReader.findUnique.mockResolvedValue(
      reader({
        tries: 10,
        nextReadAt: new Date(NOW.getTime() + 60 * MINUTE),
      }) as never,
    );
    prisma.engineOutbox.findFirst.mockResolvedValue({
      createdAt: new Date(NOW.getTime() - 180 * MINUTE),
    } as never);

    const result = await indexFreshness("user_1", NOW);

    expect(result.behind).toBe(true);
    // Ten failed tries wait 243.5 minutes in all, which began before the batch.
    expect(result.through).toBe(
      new Date(NOW.getTime() - 183.5 * MINUTE).toISOString(),
    );
  });

  it("a reader failing for hours with an empty outbox is not called up to date", async () => {
    prisma.engineMailReader.findUnique.mockResolvedValue(
      reader({
        tries: 10,
        nextReadAt: new Date(NOW.getTime() + 60 * MINUTE),
      }) as never,
    );
    prisma.engineOutbox.findFirst.mockResolvedValue(null as never);

    const result = await indexFreshness("user_1", NOW);

    expect(result.behind).toBe(true);
  });

  it("an outbox waiting longer than 15 minutes is behind", async () => {
    prisma.engineMailReader.findUnique.mockResolvedValue(reader() as never);
    prisma.engineOutbox.findFirst.mockResolvedValue({
      createdAt: new Date(NOW.getTime() - 30 * MINUTE),
    } as never);

    const result = await indexFreshness("user_1", NOW);

    expect(result.behind).toBe(true);
  });

  it("catch-up unfinished says older email is still being indexed", async () => {
    prisma.engineMailReader.findUnique.mockResolvedValue(
      reader({ catchupDone: false }) as never,
    );

    const result = await indexFreshness("user_1", NOW);

    expect(result.catchingUp).toBe(true);
    expect(result.behind).toBe(false);
  });

  it("the oldest connection counts", async () => {
    prisma.engineConnection.findMany.mockResolvedValue([
      { id: "c1" },
      { id: "c2" },
    ] as never);
    prisma.engineMailReader.findUnique.mockImplementation((async (args: {
      where: { connectionId: string };
    }) =>
      reader({
        connectionId: args.where.connectionId,
        nextReadAt:
          args.where.connectionId === "c1"
            ? new Date(NOW.getTime() + 2 * MINUTE)
            : new Date(NOW.getTime() - 40 * MINUTE),
      })) as never);

    const result = await indexFreshness("user_1", NOW);

    expect(result.behind).toBe(true);
    expect(result.through).toBe(
      new Date(NOW.getTime() - 40 * MINUTE).toISOString(),
    );
  });

  it("asks for Outlook connections as well as Gmail", async () => {
    prisma.engineMailReader.findUnique.mockResolvedValue(reader() as never);
    await indexFreshness("user_1", NOW);
    const where = prisma.engineConnection.findMany.mock.calls[0][0]?.where;
    expect(where?.source).toEqual({
      in: ["gmail", "microsoft_mail", "imap_mail"],
    });
  });
});
