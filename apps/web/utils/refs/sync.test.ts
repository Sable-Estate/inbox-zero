import { beforeEach, describe, expect, it, vi } from "vitest";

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

import type { Prisma } from "@/generated/prisma/client";
import { createRefs, EngineHttpError } from "@/utils/engine/client";
import { getEngineConfig } from "@/utils/engine/config";
import prisma from "@/utils/__mocks__/prisma";
import { REFS_PER_RUN, runRefSync } from "./sync";
import { REF_WAIT_MS } from "./store";

const clock = {
  now: () => new Date("2026-12-28T10:00:00Z"),
  expired: vi.fn(() => false),
};

function candidates(count: number) {
  return Array.from({ length: count }, (_, i) => ({
    kind: "output",
    target_id: `thing-${i}`,
    user_id: "user-1",
  }));
}

function answer(targetId: string) {
  return {
    refs: [
      {
        ref: "00K7Q2X",
        kind: "output",
        target_id: targetId,
        title: null,
        subject_id: null,
        created_at: "2026-12-28T00:00:00.000Z",
      },
    ],
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  clock.expired.mockReturnValue(false);
  vi.mocked(getEngineConfig).mockReturnValue({
    url: "http://engine.invalid",
    serviceKey: "made-up-service-key",
    claimKey: "made-up-claim-key-of-32-characters!!",
  });
  vi.mocked(prisma.$queryRaw).mockResolvedValue(candidates(2));
  vi.mocked(prisma.ref.findFirst).mockResolvedValue(null);
  vi.mocked(prisma.ref.create).mockResolvedValue({} as never);
  vi.mocked(prisma.enginePerson.findFirst).mockResolvedValue({
    id: "person-1",
    orgId: "org-1",
  } as never);
  vi.mocked(createRefs).mockImplementation(
    async (_subject, request) => answer(request.items[0].target_id) as never,
  );
});

describe("runRefSync", () => {
  it("does nothing with the engine off", async () => {
    vi.mocked(getEngineConfig).mockReturnValue(null);
    expect(await runRefSync(clock)).toEqual({ asked: 0, stored: 0, failed: 0 });
    expect(prisma.$queryRaw).not.toHaveBeenCalled();
    expect(createRefs).not.toHaveBeenCalled();
  });

  it("asks for at most REFS_PER_RUN things, only of active people, due tries only", async () => {
    await runRefSync(clock);
    const query = vi.mocked(prisma.$queryRaw).mock.calls[0][0] as Prisma.Sql;
    expect(query.values).toContain(REFS_PER_RUN);
    expect(query.sql).toContain('"retiredAt" IS NULL');
    expect(query.sql).toContain('"nextTryAt" <=');
    expect(query.sql).toContain("never_tried DESC");
  });

  it("passes REF_WAIT_MS on every call, not the client default", async () => {
    await runRefSync(clock);
    expect(createRefs).toHaveBeenCalledTimes(2);
    for (const call of vi.mocked(createRefs).mock.calls) {
      expect(call[2]).toEqual({ timeoutMs: REF_WAIT_MS });
    }
  });

  it("one refused thing does not stop the next", async () => {
    vi.mocked(createRefs)
      .mockRejectedValueOnce(new EngineHttpError(0, "timeout"))
      .mockImplementationOnce(
        async (_subject, request) =>
          answer(request.items[0].target_id) as never,
      );
    const summary = await runRefSync(clock);
    expect(summary.asked).toBe(2);
    expect(summary.stored).toBe(1);
    expect(createRefs).toHaveBeenCalledTimes(2);
  });

  it("stops when the run clock has expired and leaves the rest", async () => {
    clock.expired.mockReturnValueOnce(false).mockReturnValue(true);
    const summary = await runRefSync(clock);
    expect(summary.asked).toBe(1);
    expect(createRefs).toHaveBeenCalledTimes(1);
  });

  it("checks the clock before each call", async () => {
    clock.expired.mockReturnValue(true);
    const summary = await runRefSync(clock);
    expect(summary.asked).toBe(0);
    expect(createRefs).not.toHaveBeenCalled();
  });
});
