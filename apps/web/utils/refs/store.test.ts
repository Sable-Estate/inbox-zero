import { beforeEach, describe, expect, it, vi } from "vitest";
import { Prisma } from "@/generated/prisma/client";

vi.mock("@/utils/prisma");
vi.mock("@/utils/engine/config", () => ({
  getEngineConfig: vi.fn(() => ({
    url: "http://engine.invalid",
    serviceKey: "made-up-service-key",
    claimKey: "made-up-claim-key-of-32-characters!!",
  })),
}));
vi.mock("@/utils/engine/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/utils/engine/client")>()),
  createRefs: vi.fn(),
}));

import { createRefs, EngineHttpError } from "@/utils/engine/client";
import { getEngineConfig } from "@/utils/engine/config";
import prisma from "@/utils/__mocks__/prisma";
import { askRefForThing, REF_WAIT_MS } from "./store";

const USER = "user-1";
const REF = "00K7Q2X";

function uniqueViolation() {
  return new Prisma.PrismaClientKnownRequestError("Unique constraint", {
    code: "P2002",
    clientVersion: "7.0.0",
  });
}

function answer(ref: string, targetId = "thing-1") {
  return {
    refs: [
      {
        ref,
        kind: "output",
        target_id: targetId,
        title: null,
        subject_id: null,
        created_at: "2026-12-28T00:00:00.000Z",
      },
    ],
  };
}

// findFirst answers by the shape of its where clause.
function mockRefRows({
  own,
  held,
}: {
  own?: { id: string; shortId: string | null } | null;
  held?: { id: string } | null;
}) {
  vi.mocked(prisma.ref.findFirst).mockImplementation((async ({
    where,
  }: {
    where: Record<string, unknown>;
  }) => {
    if ("shortId" in where && where.targetId === undefined) return held ?? null;
    return own ?? null;
  }) as never);
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getEngineConfig).mockReturnValue({
    url: "http://engine.invalid",
    serviceKey: "made-up-service-key",
    claimKey: "made-up-claim-key-of-32-characters!!",
  });
  vi.mocked(prisma.enginePerson.findFirst).mockResolvedValue({
    id: "person-1",
    orgId: "org-1",
  } as never);
  vi.mocked(prisma.ref.create).mockResolvedValue({} as never);
  vi.mocked(prisma.ref.updateMany).mockResolvedValue({ count: 1 } as never);
  mockRefRows({ own: null, held: null });
});

describe("askRefForThing", () => {
  it("answers a stored id without an engine call", async () => {
    mockRefRows({ own: { id: "r1", shortId: REF } });
    expect(
      await askRefForThing({
        userId: USER,
        kind: "output",
        targetId: "thing-1",
      }),
    ).toBe(REF);
    expect(createRefs).not.toHaveBeenCalled();
  });

  it("makes no call and no person with the engine off, even with an id stored", async () => {
    vi.mocked(getEngineConfig).mockReturnValue(null);
    mockRefRows({ own: { id: "r1", shortId: REF } });
    expect(
      await askRefForThing({
        userId: USER,
        kind: "output",
        targetId: "thing-1",
      }),
    ).toBeNull();
    expect(createRefs).not.toHaveBeenCalled();
    expect(prisma.enginePerson.findFirst).not.toHaveBeenCalled();
    expect(prisma.enginePerson.create).not.toHaveBeenCalled();
  });

  it("makes no call and creates no person without an active EnginePerson", async () => {
    vi.mocked(prisma.enginePerson.findFirst).mockResolvedValue(null);
    expect(
      await askRefForThing({
        userId: USER,
        kind: "output",
        targetId: "thing-1",
      }),
    ).toBeNull();
    expect(createRefs).not.toHaveBeenCalled();
    expect(prisma.enginePerson.create).not.toHaveBeenCalled();
    expect(prisma.ref.create).not.toHaveBeenCalled();
  });

  it("stores the answered id and asks with the wait limit", async () => {
    vi.mocked(createRefs).mockResolvedValue(answer(REF) as never);
    expect(
      await askRefForThing({
        userId: USER,
        kind: "output",
        targetId: "thing-1",
      }),
    ).toBe(REF);
    expect(createRefs).toHaveBeenCalledWith(
      { personId: "person-1", orgId: "org-1" },
      { items: [{ kind: "output", target_id: "thing-1" }] },
      { timeoutMs: REF_WAIT_MS },
    );
    expect(prisma.ref.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        userId: USER,
        kind: "output",
        targetId: "thing-1",
        shortId: REF,
        alias: false,
      }),
    });
  });

  it("counts an unparseable answer as refused and waits an hour", async () => {
    vi.mocked(createRefs).mockResolvedValue({
      refs: [{ ...answer(REF).refs[0], ref: "lowercase" }],
    } as never);
    expect(
      await askRefForThing({
        userId: USER,
        kind: "output",
        targetId: "thing-1",
      }),
    ).toBeNull();
    const data = vi.mocked(prisma.ref.create).mock.calls[0][0].data;
    expect(data.shortId).toBeNull();
    expect(
      (data.nextTryAt as Date).getTime() - (data.lastTryAt as Date).getTime(),
    ).toBe(60 * 60 * 1000);
  });

  it("retries a timeout as before, without the hour wait", async () => {
    vi.mocked(createRefs).mockRejectedValue(new EngineHttpError(0, "timeout"));
    expect(
      await askRefForThing({
        userId: USER,
        kind: "output",
        targetId: "thing-1",
      }),
    ).toBeNull();
    const data = vi.mocked(prisma.ref.create).mock.calls[0][0].data;
    expect(data.shortId).toBeNull();
    expect(data.nextTryAt).toEqual(data.lastTryAt);
  });

  it("waits an hour after the engine refuses the request itself", async () => {
    vi.mocked(createRefs).mockRejectedValue(
      new EngineHttpError(400, "invalid_refs-create"),
    );
    await askRefForThing({ userId: USER, kind: "output", targetId: "thing-1" });
    const data = vi.mocked(prisma.ref.create).mock.calls[0][0].data;
    expect(
      (data.nextTryAt as Date).getTime() - (data.lastTryAt as Date).getTime(),
    ).toBe(60 * 60 * 1000);
  });

  it("does not store an id already held for another thing, and records the try", async () => {
    vi.mocked(createRefs).mockResolvedValue(answer(REF) as never);
    vi.mocked(prisma.ref.create).mockRejectedValueOnce(uniqueViolation());
    mockRefRows({ own: null, held: { id: "other-row" } });
    expect(
      await askRefForThing({
        userId: USER,
        kind: "output",
        targetId: "thing-1",
      }),
    ).toBeNull();
    // The second create records the try without an id.
    const second = vi.mocked(prisma.ref.create).mock.calls[1][0].data;
    expect(second.shortId).toBeNull();
    expect(prisma.ref.updateMany).not.toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ shortId: REF }),
      }),
    );
  });

  it("one row and no error when the same id is stored twice at once", async () => {
    vi.mocked(createRefs).mockResolvedValue(answer(REF) as never);
    vi.mocked(prisma.ref.create).mockRejectedValueOnce(uniqueViolation());
    mockRefRows({ own: { id: "r1", shortId: REF } });
    // The stored check ran before the other writer committed.
    vi.mocked(prisma.ref.findFirst).mockResolvedValueOnce(null);
    expect(
      await askRefForThing({
        userId: USER,
        kind: "output",
        targetId: "thing-1",
      }),
    ).toBe(REF);
    expect(prisma.ref.create).toHaveBeenCalledTimes(1);
  });

  it("fills an id-less row of the same thing without overwriting a stored id", async () => {
    vi.mocked(createRefs).mockResolvedValue(answer(REF) as never);
    vi.mocked(prisma.ref.create).mockRejectedValueOnce(uniqueViolation());
    mockRefRows({ own: { id: "r1", shortId: null }, held: null });
    expect(
      await askRefForThing({
        userId: USER,
        kind: "output",
        targetId: "thing-1",
      }),
    ).toBe(REF);
    expect(prisma.ref.updateMany).toHaveBeenCalledWith({
      where: { id: "r1", shortId: null },
      data: expect.objectContaining({ shortId: REF }),
    });
  });

  it("a later failed try never overwrites a stored id", async () => {
    vi.mocked(createRefs).mockRejectedValue(new EngineHttpError(0, "timeout"));
    vi.mocked(prisma.ref.create).mockRejectedValueOnce(uniqueViolation());
    mockRefRows({ own: null, held: null });
    expect(
      await askRefForThing({
        userId: USER,
        kind: "output",
        targetId: "thing-1",
      }),
    ).toBeNull();
    expect(prisma.ref.updateMany).toHaveBeenCalledWith({
      where: {
        userId: USER,
        kind: "output",
        targetId: "thing-1",
        alias: false,
        shortId: null,
      },
      data: expect.objectContaining({ lastTryAt: expect.any(Date) }),
    });
  });
});
