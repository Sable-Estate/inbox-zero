import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { after } from "next/server";
import { FakeEngine } from "@/__tests__/helpers/engine-fake";
import prisma from "@/utils/__mocks__/prisma";

vi.mock("@/utils/prisma");
vi.mock("@/env", () => ({
  env: {
    ENGINE_URL: "http://engine.invalid",
    ENGINE_SERVICE_KEY: "made-up-service-key",
    ENGINE_CLAIM_KEY: "made-up-claim-key-of-32-characters!!",
  },
}));
vi.mock("@/utils/auth", () => ({
  auth: vi.fn(async () => ({ user: { id: "ann", email: "ann@example.com" } })),
}));
vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  after: vi.fn(),
}));
const joinedMock = vi.hoisted(() => ({
  joined: { runner: true, driveCopy: true },
  startWorkflowByHand: vi.fn(),
  stopWorkflow: vi.fn(),
  undoWorkflowSend: vi.fn(),
  copyWorkflowToDrive: vi.fn(),
  trashWorkflowCopy: vi.fn(),
  hasWorkflowCopy: vi.fn(),
  hasWaitingMail: vi.fn(),
}));
vi.mock("@/utils/workflows/joined", () => joinedMock);

import {
  cleanUpGoneWorkflowAction,
  hideWorkflowAction,
  removeWorkflowAction,
  restoreWorkflowAction,
  saveWorkflowAction,
  startRunAction,
  switchWorkflowAction,
  undoSendAction,
} from "@/utils/actions/workflows";

let engine: FakeEngine;

beforeEach(() => {
  vi.clearAllMocks();
  engine = new FakeEngine();
  vi.stubGlobal("fetch", engine.fetch);
  vi.mocked(after).mockImplementation(((work: () => Promise<void>) =>
    work()) as never);
  joinedMock.joined.runner = true;
  joinedMock.stopWorkflow.mockResolvedValue(undefined);
  joinedMock.hasWorkflowCopy.mockResolvedValue(true);
  joinedMock.hasWaitingMail.mockResolvedValue(false);
  prisma.emailAccount.findUnique.mockResolvedValue({
    email: "ann@example.com",
    account: { userId: "ann", provider: "google" },
  } as never);
  prisma.enginePerson.findFirst.mockResolvedValue({
    id: "p-ann",
    orgId: "org-1",
  } as never);
  prisma.engineConnection.findMany.mockResolvedValue([]);
  prisma.emailAccount.findMany.mockResolvedValue([]);
});
afterEach(() => vi.unstubAllGlobals());

const content = (name = "Secret plan name") => ({
  name,
  kind: "workflow" as const,
  trigger: { type: "hand" as const },
  steps: [
    {
      id: "s1",
      do: "send" as const,
      instruction: "Secret instruction text",
      to: ["private.person@example.com"],
    },
  ],
});

async function created() {
  const r = await saveWorkflowAction("acc-1", {
    content: content(),
    requestId: "r1",
  });
  const outcome = r?.data;
  if (!outcome?.ok) throw new Error("save failed");
  return outcome.value;
}

describe("workflow actions and the other jobs", () => {
  it("copies to Raven Drive after a save and a restore, and stops waiting mail after an edit and restore", async () => {
    const w = await created();
    expect(joinedMock.copyWorkflowToDrive).toHaveBeenCalledWith({
      userId: "ann",
      emailAccountId: "acc-1",
      workflowId: w.id,
    });
    expect(joinedMock.stopWorkflow).not.toHaveBeenCalled();

    await saveWorkflowAction("acc-1", {
      id: w.id,
      from: 1,
      content: content("Two"),
      requestId: "r2",
    });
    expect(joinedMock.stopWorkflow).toHaveBeenCalledTimes(1);

    await restoreWorkflowAction("acc-1", { id: w.id, version: 1, from: 2 });
    expect(joinedMock.stopWorkflow).toHaveBeenCalledTimes(2);
    expect(joinedMock.copyWorkflowToDrive).toHaveBeenCalledTimes(3);
  });

  it("stops waiting mail after off, but not after on", async () => {
    const w = await created();
    await switchWorkflowAction("acc-1", { id: w.id, on: true });
    expect(joinedMock.stopWorkflow).not.toHaveBeenCalled();
    await switchWorkflowAction("acc-1", { id: w.id, on: false });
    expect(joinedMock.stopWorkflow).toHaveBeenCalledWith({
      userId: "ann",
      workflowId: w.id,
    });
  });

  it("hides first (off and stopped) and deletes and trashes the copy only when asked", async () => {
    const w = await created();
    await hideWorkflowAction("acc-1", { id: w.id });
    expect(joinedMock.stopWorkflow).toHaveBeenCalledTimes(1);
    expect(engine.requests.filter((r) => r.method === "DELETE")).toHaveLength(
      0,
    );
    expect(joinedMock.trashWorkflowCopy).not.toHaveBeenCalled();

    await removeWorkflowAction("acc-1", { id: w.id });
    expect(engine.requests.filter((r) => r.method === "DELETE")).toHaveLength(
      1,
    );
    // Once before the delete and once after it, for mail held in between.
    expect(joinedMock.stopWorkflow).toHaveBeenCalledTimes(3);
    expect(joinedMock.trashWorkflowCopy).toHaveBeenCalledWith({
      userId: "ann",
      emailAccountId: "acc-1",
      workflowId: w.id,
    });
  });

  it("takes no waiting mail back, and deletes nothing, when Undo of a first save is refused", async () => {
    const w = await created();
    joinedMock.stopWorkflow.mockClear();
    const refused = await removeWorkflowAction("acc-1", {
      id: w.id,
      ifVersion: w.version + 1,
    });
    expect(refused?.data).toEqual({ ok: false, problem: "changed" });
    expect(joinedMock.stopWorkflow).not.toHaveBeenCalled();
    expect(joinedMock.trashWorkflowCopy).not.toHaveBeenCalled();
    expect(engine.requests.filter((r) => r.method === "DELETE")).toHaveLength(
      0,
    );

    const done = await removeWorkflowAction("acc-1", {
      id: w.id,
      ifVersion: w.version,
    });
    expect(done?.data).toMatchObject({ ok: true });
    expect(joinedMock.stopWorkflow).toHaveBeenCalledTimes(1);
    expect(joinedMock.trashWorkflowCopy).toHaveBeenCalledTimes(1);
  });

  it("takes waiting mail back when Undo of a first save finds the workflow gone", async () => {
    const w = await created();
    await removeWorkflowAction("acc-1", { id: w.id });
    joinedMock.stopWorkflow.mockClear();
    const again = await removeWorkflowAction("acc-1", {
      id: w.id,
      ifVersion: w.version,
    });
    expect(again?.data).toEqual({ ok: false, problem: "gone" });
    expect(joinedMock.stopWorkflow).toHaveBeenCalledTimes(1);
  });

  it("removes the Raven Drive copy also when the engine says it is gone already", async () => {
    const w = await created();
    await removeWorkflowAction("acc-1", { id: w.id });
    joinedMock.trashWorkflowCopy.mockClear();
    const again = await removeWorkflowAction("acc-1", { id: w.id });
    expect(again?.data).toEqual({ ok: false, problem: "gone" });
    expect(joinedMock.trashWorkflowCopy).toHaveBeenCalledTimes(1);
  });

  it("after a lost delete answer, takes waiting mail back and removes the copy once when the workflow is gone", async () => {
    const w = await created();
    await removeWorkflowAction("acc-1", { id: w.id });
    joinedMock.stopWorkflow.mockClear();
    joinedMock.trashWorkflowCopy.mockClear();
    joinedMock.hasWaitingMail.mockResolvedValue(true);
    const done = await cleanUpGoneWorkflowAction("acc-1", { id: w.id });
    expect(done?.data).toEqual({ ok: true, value: true });
    expect(joinedMock.stopWorkflow).toHaveBeenCalledTimes(1);
    expect(joinedMock.trashWorkflowCopy).toHaveBeenCalledTimes(1);
    expect(joinedMock.trashWorkflowCopy).toHaveBeenCalledWith({
      userId: "ann",
      emailAccountId: "acc-1",
      workflowId: w.id,
    });
  });

  it("does nothing for a workflow id that has no copy and no waiting mail for this person", async () => {
    joinedMock.hasWorkflowCopy.mockResolvedValue(false);
    joinedMock.hasWaitingMail.mockResolvedValue(false);
    const done = await cleanUpGoneWorkflowAction("acc-1", {
      id: "somebody-elses-workflow",
    });
    expect(done?.data).toEqual({ ok: true, value: false });
    expect(joinedMock.hasWorkflowCopy).toHaveBeenCalledWith({
      userId: "ann",
      emailAccountId: "acc-1",
      workflowId: "somebody-elses-workflow",
    });
    expect(joinedMock.stopWorkflow).not.toHaveBeenCalled();
    expect(joinedMock.trashWorkflowCopy).not.toHaveBeenCalled();
  });

  it("cleans up a gone workflow that only has waiting mail left", async () => {
    const w = await created();
    await removeWorkflowAction("acc-1", { id: w.id });
    joinedMock.stopWorkflow.mockClear();
    joinedMock.hasWorkflowCopy.mockResolvedValue(false);
    joinedMock.hasWaitingMail.mockResolvedValue(true);
    const done = await cleanUpGoneWorkflowAction("acc-1", { id: w.id });
    expect(done?.data).toEqual({ ok: true, value: true });
    expect(joinedMock.stopWorkflow).toHaveBeenCalledTimes(1);
  });

  it("answers unreachable, so the screen tries again, when the engine gives no answer to the check", async () => {
    const w = await created();
    engine.down = 503;
    const done = await cleanUpGoneWorkflowAction("acc-1", { id: w.id });
    expect(done?.data).toEqual({ ok: false, problem: "unreachable" });
    expect(joinedMock.trashWorkflowCopy).not.toHaveBeenCalled();
  });

  it("keeps the Raven Drive copy when waiting mail could not be taken back, so a second try finds it", async () => {
    const w = await created();
    await removeWorkflowAction("acc-1", { id: w.id });
    joinedMock.trashWorkflowCopy.mockClear();
    joinedMock.hasWaitingMail.mockResolvedValue(true);
    joinedMock.stopWorkflow.mockRejectedValue(new Error("down"));
    const first = await cleanUpGoneWorkflowAction("acc-1", { id: w.id });
    expect(first?.data).toEqual({ ok: false, problem: "unreachable" });
    expect(joinedMock.trashWorkflowCopy).not.toHaveBeenCalled();
    joinedMock.stopWorkflow.mockResolvedValue(undefined);

    const second = await cleanUpGoneWorkflowAction("acc-1", { id: w.id });
    expect(second?.data).toEqual({ ok: true, value: true });
    expect(joinedMock.trashWorkflowCopy).toHaveBeenCalledTimes(1);
  });

  it("keeps the Raven Drive copy when a delete could not take waiting mail back", async () => {
    const w = await created();
    joinedMock.stopWorkflow.mockRejectedValue(new Error("down"));
    const removed = await removeWorkflowAction("acc-1", { id: w.id });
    expect(removed?.data).toEqual({ ok: false, problem: "unreachable" });
    expect(joinedMock.trashWorkflowCopy).not.toHaveBeenCalled();
  });

  it("takes mail back only when it is waiting, never because the drive could not be read", async () => {
    const w = await created();
    await removeWorkflowAction("acc-1", { id: w.id });
    joinedMock.stopWorkflow.mockClear();
    joinedMock.trashWorkflowCopy.mockClear();
    joinedMock.hasWorkflowCopy.mockRejectedValue(new Error("drive down"));
    joinedMock.hasWaitingMail.mockResolvedValue(false);
    const done = await cleanUpGoneWorkflowAction("acc-1", { id: w.id });
    expect(done?.data).toEqual({ ok: false, problem: "unreachable" });
    expect(joinedMock.stopWorkflow).not.toHaveBeenCalled();
    expect(joinedMock.trashWorkflowCopy).not.toHaveBeenCalled();
  });

  it("removes only the copy, without stopping anything, when no mail waits", async () => {
    const w = await created();
    await removeWorkflowAction("acc-1", { id: w.id });
    joinedMock.stopWorkflow.mockClear();
    joinedMock.trashWorkflowCopy.mockClear();
    joinedMock.hasWaitingMail.mockResolvedValue(false);
    const done = await cleanUpGoneWorkflowAction("acc-1", { id: w.id });
    expect(done?.data).toEqual({ ok: true, value: true });
    expect(joinedMock.stopWorkflow).not.toHaveBeenCalled();
    expect(joinedMock.trashWorkflowCopy).toHaveBeenCalledTimes(1);
  });

  it("touches nothing of a workflow that is still there", async () => {
    const w = await created();
    joinedMock.stopWorkflow.mockClear();
    joinedMock.trashWorkflowCopy.mockClear();
    const done = await cleanUpGoneWorkflowAction("acc-1", { id: w.id });
    expect(done?.data).toEqual({ ok: true, value: false });
    expect(joinedMock.stopWorkflow).not.toHaveBeenCalled();
    expect(joinedMock.trashWorkflowCopy).not.toHaveBeenCalled();
  });

  it("keeps the change and goes on when stopping or copying fails", async () => {
    joinedMock.stopWorkflow.mockRejectedValue(new Error("down"));
    joinedMock.copyWorkflowToDrive.mockRejectedValue(new Error("down"));
    const w = await created();
    const r = await switchWorkflowAction("acc-1", { id: w.id, on: false });
    expect(r?.data).toMatchObject({ ok: true, value: { state: "off" } });
  });

  describe("taking waiting mail back after a change", () => {
    it("tries again at once, and says nothing, when the first try fails and the second works", async () => {
      const w = await created();
      joinedMock.stopWorkflow.mockClear();
      joinedMock.stopWorkflow.mockRejectedValueOnce(new Error("down"));
      const r = await switchWorkflowAction("acc-1", { id: w.id, on: false });
      expect(joinedMock.stopWorkflow).toHaveBeenCalledTimes(2);
      expect(r?.data).toMatchObject({ ok: true, value: { state: "off" } });
      expect(r?.data).not.toHaveProperty("mailMayStillGo");
    });

    it("keeps the change, tries three times and says one letter may still be sent, for off, save, restore and hide", async () => {
      const w = await created();
      joinedMock.stopWorkflow.mockRejectedValue(new Error("down"));

      const calls = async (
        run: () => Promise<{ data?: unknown } | undefined>,
      ) => {
        joinedMock.stopWorkflow.mockClear();
        const r = await run();
        expect(joinedMock.stopWorkflow).toHaveBeenCalledTimes(3);
        expect(r?.data).toMatchObject({ ok: true, mailMayStillGo: true });
      };
      await calls(() => switchWorkflowAction("acc-1", { id: w.id, on: false }));
      await calls(() => hideWorkflowAction("acc-1", { id: w.id }));
      await calls(() =>
        saveWorkflowAction("acc-1", {
          id: w.id,
          from: 1,
          content: content("Two"),
          requestId: "r2",
        }),
      );
      await calls(() =>
        restoreWorkflowAction("acc-1", { id: w.id, version: 1, from: 2 }),
      );
    }, 20_000);
  });

  it("answers failed, not too_late, when taking a letter back threw", async () => {
    joinedMock.undoWorkflowSend.mockRejectedValueOnce(new Error("down"));
    const input = { runId: "run-1", stepId: "s1" };
    expect((await undoSendAction("acc-1", input))?.data).toBe("failed");
    joinedMock.undoWorkflowSend.mockResolvedValueOnce("too_late");
    expect((await undoSendAction("acc-1", input))?.data).toBe("too_late");
  });

  it("starts a run by hand only when the runner is there", async () => {
    const id = "00000000-0000-4000-8000-000000000001";
    joinedMock.joined.runner = false;
    expect(
      (await startRunAction("acc-1", { id: "w", clickId: id }))?.data,
    ).toMatchObject({ ok: false });
    expect(joinedMock.startWorkflowByHand).not.toHaveBeenCalled();
    joinedMock.joined.runner = true;
    joinedMock.startWorkflowByHand.mockResolvedValue({ runId: "run-1" });
    expect(
      (await startRunAction("acc-1", { id: "w", clickId: id }))?.data,
    ).toMatchObject({ ok: true });
    expect(joinedMock.startWorkflowByHand).toHaveBeenCalledWith({
      userId: "ann",
      workflowId: "w",
      clickId: id,
    });
  });

  it("passes on why the runner started nothing, and says it is starting to a second press", async () => {
    joinedMock.startWorkflowByHand.mockResolvedValue({ problem: "starting" });
    const answer = await startRunAction("acc-1", {
      id: "w",
      clickId: "00000000-0000-4000-8000-000000000003",
    });
    expect(answer?.data).toEqual({ ok: false, problem: "starting" });
    joinedMock.startWorkflowByHand.mockResolvedValue({ problem: "gone" });
    expect(
      (
        await startRunAction("acc-1", {
          id: "w",
          clickId: "00000000-0000-4000-8000-000000000003",
        })
      )?.data,
    ).toEqual({ ok: false, problem: "gone" });
  });

  it("says unreachable, and starts nothing, when the runner could not start it", async () => {
    joinedMock.startWorkflowByHand.mockResolvedValue({
      problem: "unreachable",
    });
    expect(
      (
        await startRunAction("acc-1", {
          id: "w",
          clickId: "00000000-0000-4000-8000-000000000002",
        })
      )?.data,
    ).toEqual({ ok: false, problem: "unreachable" });
  });

  it("writes no name, instruction or address to any log line", async () => {
    const lines: string[] = [];
    const spies = (["log", "warn", "error", "info"] as const).map((m) =>
      vi.spyOn(console, m).mockImplementation((...args: unknown[]) => {
        lines.push(args.map(String).join(" "));
      }),
    );
    const w = await created();
    await saveWorkflowAction("acc-1", {
      id: w.id,
      from: 9,
      content: content(),
      requestId: "bad",
    });
    engine.down = 503;
    await switchWorkflowAction("acc-1", { id: w.id, on: false });
    await saveWorkflowAction("acc-1", {
      content: { ...content(), steps: [] },
      requestId: "v",
    });
    for (const spy of spies) spy.mockRestore();
    expect(lines.length).toBeGreaterThan(0);
    const all = lines.join("\n");
    for (const secret of [
      "Secret plan name",
      "Secret instruction text",
      "private.person@example.com",
    ])
      expect(all).not.toContain(secret);
  });
});
