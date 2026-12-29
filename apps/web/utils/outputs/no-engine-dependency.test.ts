import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import { getSavedOutput } from "./get-output";
import { listSavedOutputs } from "./list-outputs";
import { saveOutput } from "./save-output";

vi.mock("@/utils/prisma");

const { getEngineFeed, registerEngineFeed } = vi.hoisted(() => ({
  getEngineFeed: vi.fn(() => {
    throw new Error("the engine must not be called by this job");
  }),
  registerEngineFeed: vi.fn(() => {
    throw new Error("the engine must not be called by this job");
  }),
}));
vi.mock("@/utils/engine/feed", () => ({ getEngineFeed, registerEngineFeed }));

describe("outputs never depend on the engine", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("saves without touching the engine feed registry", async () => {
    prisma.savedOutput.upsert.mockResolvedValue({ id: "out_1" } as never);

    await saveOutput({
      userId: "user_1",
      requestKey: "req_1",
      title: "T",
      text: "X",
      appName: null,
      madeAt: new Date(),
      sources: [],
    });

    expect(getEngineFeed).not.toHaveBeenCalled();
    expect(registerEngineFeed).not.toHaveBeenCalled();
  });

  it("lists and reads outputs without touching the engine feed registry", async () => {
    prisma.savedOutput.findMany.mockResolvedValue([]);
    prisma.savedOutput.findFirst.mockResolvedValue(null);

    await listSavedOutputs({ userId: "user_1" });
    await getSavedOutput({ userId: "user_1", outputId: "out_1" });

    expect(getEngineFeed).not.toHaveBeenCalled();
    expect(registerEngineFeed).not.toHaveBeenCalled();
  });
});
