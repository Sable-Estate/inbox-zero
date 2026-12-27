import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  sends: 0,
  failNextSend: null as null | Error,
  redis: new Map<string, unknown>(),
  mails: new Map<string, Record<string, unknown> | null>(),
  pushes: [] as { key: string; title: string; body: string }[],
  archived: 0,
  cancelMode: null as null | "throw_once" | "throw" | "too_late",
  cancelCalls: 0,
  countFails: false,
  personFails: false,
  saveFails: false,
  engine: null as null | {
    api: Record<string, (...args: never[]) => Promise<unknown>>;
  },
}));

vi.mock("server-only", () => ({}));
vi.mock("@upstash/qstash", () => ({
  Client: class {
    publishJSON = vi.fn().mockResolvedValue({ messageId: "test-message" });
  },
}));
vi.mock("@/utils/redis", () => ({
  redis: {
    set: vi.fn(async (key: string, value: unknown) => {
      h.redis.set(key, value);
      return "OK";
    }),
    get: vi.fn(async (key: string) => h.redis.get(key) ?? null),
    eval: vi.fn(async () => ["", "0"]),
    del: vi.fn(async (key: string) => (h.redis.delete(key) ? 1 : 0)),
  },
}));
vi.mock("@/utils/email/sent-message-open/sent-message-open.server", () => ({
  sendHtmlEmailWithOpenTracking: vi.fn(async () => {
    if (h.failNextSend) {
      const error = h.failNextSend;
      h.failNextSend = null;
      throw error;
    }
    h.sends += 1;
    return { messageId: `sent-${h.sends}`, threadId: "thread-1" };
  }),
}));
vi.mock("@/utils/email/provider", () => ({
  createEmailProvider: vi.fn(async () => ({
    name: "google",
    getSentMessages: vi.fn(async () => []),
    getMessage: vi.fn(),
  })),
}));
vi.mock("@/utils/scheduled-email/service", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/utils/scheduled-email/service")>();
  return {
    ...actual,
    cancelHeldEmail: vi.fn(async (...args: [string, string]) => {
      if (h.cancelMode) h.cancelCalls += 1;
      if (h.cancelMode === "throw_once") {
        h.cancelMode = null;
        throw new Error("database busy");
      }
      if (h.cancelMode === "throw") throw new Error("database busy");
      if (h.cancelMode === "too_late") return "too_late" as const;
      return actual.cancelHeldEmail(...args);
    }),
  };
});
vi.mock("@/utils/workflows/runner/store", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/utils/workflows/runner/store")>();
  return {
    ...actual,
    countLast24Hours: vi.fn(async (...args: [string, Date]) => {
      if (h.countFails) throw new Error("database busy");
      return actual.countLast24Hours(...args);
    }),
  };
});
vi.mock("@/utils/outputs/save-output", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/utils/outputs/save-output")>();
  return {
    ...actual,
    saveOutput: vi.fn(async (...args: Parameters<typeof actual.saveOutput>) => {
      if (h.saveFails) throw new Error("database busy");
      return actual.saveOutput(...args);
    }),
  };
});
vi.mock("@/utils/workflows/runner/person", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/utils/workflows/runner/person")>();
  return {
    ...actual,
    loadPerson: vi.fn(async (...args: [string]) => {
      if (h.personFails) throw new Error("database busy");
      return actual.loadPerson(...args);
    }),
  };
});
vi.mock("@/utils/engine/client", async (importOriginal) => {
  const call =
    (name: string) =>
    (...args: never[]) =>
      h.engine?.api[name](...args);
  return {
    ...(await importOriginal<typeof import("@/utils/engine/client")>()),
    startWorkflowRun: call("startWorkflowRun"),
    claimWorkflowStep: call("claimWorkflowStep"),
    readWorkflow: call("readWorkflow"),
    reportWorkflowRun: call("reportWorkflowRun"),
  };
});
vi.mock("@/utils/ai/workflows/write", () => ({
  writeMail: vi.fn(async () => ({ subject: "Own subject", text: "Thanks." })),
}));
vi.mock("@/utils/email/reply-body", () => ({
  buildDraftReplyBody: vi.fn(
    async ({ text }: { text: string }) => `<p>${text}</p>`,
  ),
}));
vi.mock("@/utils/mobile-push", () => ({
  sendMobilePushNotification: vi.fn(
    async (input: {
      deduplicationKey: string;
      notification: { title: string; body: string };
    }) => {
      h.pushes.push({
        key: input.deduplicationKey,
        title: input.notification.title,
        body: input.notification.body,
      });
    },
  ),
}));
vi.mock("@/utils/premium", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/utils/premium")>()),
  hasAiAccess: vi.fn(() => true),
}));
vi.mock("@/utils/workflows/runner/steps", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/utils/workflows/runner/steps")>()),
  itemBlocks: vi.fn(async () => []),
  hasModelAccess: vi.fn(async () => true),
  modelAccount: vi.fn(async () => ({ id: "acc", email: "x", user: {} })),
}));
vi.mock("@/utils/workflows/runner/mail", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/utils/workflows/runner/mail")>()),
  readLiveMail: vi.fn(
    async ({ item }: { item: { itemId: string } }) =>
      h.mails.get(item.itemId) ?? null,
  ),
  openProvider: vi.fn(async () => ({
    archiveThread: vi.fn(async () => {
      h.archived += 1;
    }),
    createDraft: vi.fn(async () => ({ id: "draft1" })),
    deleteDraft: vi.fn(async () => {}),
  })),
}));

import { createScopedLogger } from "@/utils/logger";
import prisma from "@/utils/prisma";
import { cancelHeldEmail } from "@/utils/scheduled-email/service";
import { advanceRun } from "@/utils/workflows/runner/advance";
import { runnerHooks } from "@/utils/workflows/runner/hooks";
import { loadPerson } from "@/utils/workflows/runner/person";
import { startRun } from "@/utils/workflows/runner/start";
import { readState, takeRunLease } from "@/utils/workflows/runner/store";
import { createFakeEngine } from "@/utils/workflows/runner/test-support/fake-engine";
import type { ItemRef } from "@/utils/workflows/runner/state";
import type { WorkflowStep } from "@/utils/engine/workflow-types";

vi.setConfig({ testTimeout: 90_000 });

const suffix = Math.random().toString(36).slice(2, 8);
const SECOND = 1000;
const MINUTE = 60 * SECOND;
const logger = createScopedLogger("workflow-advance-test");
const users: string[] = [];
let seq = 0;

const steps: WorkflowStep[] = [
  { id: "s0", do: "archive", instruction: "archive it" },
  { id: "s1", do: "reply", instruction: "answer politely", to: ["sender"] },
];

type Fixture = Awaited<ReturnType<typeof setup>>;

async function setup(workflowSteps = steps) {
  seq += 1;
  const personId = `adv-person-${seq}-${suffix}`;
  const email = `wfadv-${seq}-${suffix}@example.com`;
  const user = await prisma.user.create({ data: { email } });
  users.push(user.id);
  const account = await prisma.account.create({
    data: {
      userId: user.id,
      provider: "google",
      providerAccountId: `provider-${email}`,
      type: "oauth",
    },
  });
  const emailAccount = await prisma.emailAccount.create({
    data: { accountId: account.id, email, userId: user.id },
  });
  await prisma.enginePerson.create({
    data: { id: personId, userId: user.id, orgId: "org1" },
  });
  await prisma.engineConnection.create({
    data: {
      id: `conn-${seq}-${suffix}`,
      personId,
      source: "gmail",
      sourceRowId: emailAccount.id,
      accountHash: "h",
      epoch: "e",
      nextFullListAt: new Date(),
    },
  });
  const engine = createFakeEngine();
  h.engine = engine as never;
  engine.put(personId, { id: "wf1", steps: workflowSteps });
  const person = await loadPerson(personId);
  if (!person) throw new Error("no person");
  const connectionId = `conn-${seq}-${suffix}`;
  const trigger: ItemRef = {
    connectionId,
    itemId: "m1",
    kind: "email",
    source: "gmail",
    threadId: "t1",
  };
  return {
    personId,
    user,
    email,
    emailAccountId: emailAccount.id,
    engine,
    person,
    trigger,
    key: `item:${connectionId}:m1`,
  };
}

const clock = () => ({ now: () => new Date(), expired: () => false });

function begin(f: Fixture, extra: { byHand?: boolean; skip?: string } = {}) {
  return startRun({
    person: f.person,
    workflowId: "wf1",
    runKey: f.key,
    byHand: extra.byHand ?? false,
    trigger: extra.byHand ? null : f.trigger,
    skip: extra.skip,
    now: new Date(),
    logger,
  });
}

// One pass over the open runs of a person that are due: each under its lease,
// the way the minute run does it, never more than 5.
async function pass(f: Fixture) {
  const rows = await prisma.workflowRun.findMany({
    where: {
      personId: f.personId,
      finishedAt: null,
      nextTryAt: { lte: new Date() },
    },
    take: 5,
  });
  for (const row of rows) {
    const lease = await takeRunLease(row.id, new Date());
    if (lease) await advanceRun({ rowId: row.id, lease, clock: clock() });
  }
}

// Passes, moving the clock when nothing is due, until the run is closed.
async function untilDone(f: Fixture, max = 40) {
  for (let i = 0; i < max; i++) {
    const row = await prisma.workflowRun.findFirst({
      where: { personId: f.personId, workflowId: "wf1" },
    });
    if (!row || row.finishedAt) return row;
    if (row.nextTryAt.getTime() > Date.now()) {
      vi.setSystemTime(new Date(row.nextTryAt.getTime() + 1));
    }
    if (row.leaseUntil && row.leaseUntil.getTime() > Date.now()) {
      vi.setSystemTime(new Date(row.leaseUntil.getTime() + 1));
    }
    await pass(f).catch(() => undefined);
    vi.setSystemTime(new Date(Date.now() + 2 * SECOND));
  }
  throw new Error("the run did not end in the passes it was given");
}

const rowOf = (f: Fixture) =>
  prisma.workflowRun.findFirstOrThrow({ where: { personId: f.personId } });

function expectFinishedWithReports(f: Fixture, ids = ["s0", "s1"]) {
  const run = f.engine.runsOf(f.personId)[0];
  expect(run.finished).toBe(true);
  expect((run.reports as { id: string }[]).map((r) => r.id).sort()).toEqual(
    [...ids].sort(),
  );
}

describe.skipIf(!process.env.RUN_DB_TESTS)(
  "Workflow runs from start to report",
  () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date());
      h.sends = 0;
      h.archived = 0;
      h.failNextSend = null;
      h.cancelMode = null;
      h.cancelCalls = 0;
      h.countFails = false;
      h.personFails = false;
      h.saveFails = false;
      h.pushes = [];
      h.redis.clear();
      h.mails = new Map([
        [
          "m1",
          {
            id: "m1",
            threadId: "t1",
            headers: {
              from: "Anna <anna@example.com>",
              to: "me@example.com",
              subject: "Invoice",
              "message-id": "<m1@example.com>",
            },
          },
        ],
      ]);
      runnerHooks.after = () => undefined;
    });

    afterAll(async () => {
      vi.useRealTimers();
      runnerHooks.after = () => undefined;
      await prisma.user.deleteMany({ where: { id: { in: users } } });
    });

    it("runs a workflow from start to report: steps in order, one letter, a finished report", async () => {
      const f = await setup();
      expect(await begin(f)).toBe("started");
      const row = await untilDone(f);
      expect(row?.finishedAt).not.toBeNull();
      expect(h.archived).toBe(1);
      expect(h.sends).toBe(1);
      expectFinishedWithReports(f);
      const run = f.engine.runsOf(f.personId)[0];
      expect(run.reports).toEqual([
        { id: "s0", status: "done" },
        { id: "s1", status: "done" },
      ]);
      expect(readState(await rowOf(f)).phase).toBe("done");
      expect(JSON.stringify((await rowOf(f)).state)).not.toContain("Thanks.");
    });

    it("does not start a second run for the same item however often it is looked at", async () => {
      const f = await setup();
      const results = [];
      for (let i = 0; i < 10; i++) results.push(await begin(f));
      expect(results.filter((r) => r === "started")).toHaveLength(1);
      expect(
        await prisma.workflowRun.count({ where: { personId: f.personId } }),
      ).toBe(1);
      expect(f.engine.runsOf(f.personId)).toHaveLength(1);
    });

    it("starts nothing and stores nothing while the workflow is off", async () => {
      const f = await setup();
      const w = f.engine.workflow(f.personId, "wf1");
      if (w) w.state = "off";
      expect(await begin(f)).toBe("not_started");
      expect(
        await prisma.workflowRun.count({ where: { personId: f.personId } }),
      ).toBe(0);
      expect(f.engine.runsOf(f.personId)).toHaveLength(0);
    });

    it("reports all steps skipped too_late for a run started late, and does no step", async () => {
      const f = await setup();
      await begin(f, { skip: "too_late" });
      await untilDone(f);
      const run = f.engine.runsOf(f.personId)[0];
      expect(run.reports).toEqual([
        { id: "s0", status: "skipped", code: "too_late" },
        { id: "s1", status: "skipped", code: "too_late" },
      ]);
      expect(run.finished).toBe(true);
      expect(h.archived).toBe(0);
      expect(h.sends).toBe(0);
    });

    describe("stopping the process after each point and going on", () => {
      for (const point of [
        "own_row",
        "start",
        "letter_saved",
        "claim",
        "hold",
        "release",
        "report",
      ] as const) {
        it(`after ${point}: at most one letter, always a finished report`, async () => {
          const f = await setup();
          let armed = true;
          runnerHooks.after = (p) => {
            if (p === point && armed) {
              armed = false;
              throw new Error(`stopped after ${p}`);
            }
          };
          await begin(f).catch(() => undefined);
          // The process is gone; whatever it held runs out.
          vi.setSystemTime(new Date(Date.now() + 7 * MINUTE));
          // A second look at the same item finds its own row and goes on from it.
          await begin(f).catch(() => undefined);
          await untilDone(f);
          expect(armed).toBe(false);
          expect(h.sends).toBeLessThanOrEqual(1);
          if (point === "claim") {
            // The claim ran out before anyone held a letter: it is not sent, and
            // the id is blocked for good.
            expect(h.sends).toBe(0);
            expect(f.engine.runsOf(f.personId)[0].reports).toContainEqual({
              id: "s1",
              status: "failed",
              code: "send_interrupted",
            });
          } else {
            expect(h.sends).toBe(1);
          }
          expectFinishedWithReports(f);
          expect(
            await prisma.workflowRun.count({ where: { personId: f.personId } }),
          ).toBe(1);
        });
      }

      it("after the provider accepted the letter: never sent again, still a finished report", async () => {
        const f = await setup();
        runnerHooks.after = (p) => {
          if (p === "release") {
            h.failNextSend = new Error("stopped after the provider accepted");
          }
        };
        await begin(f);
        // The provider took the letter, then the process stopped.
        const { sendHtmlEmailWithOpenTracking } = await import(
          "@/utils/email/sent-message-open/sent-message-open.server"
        );
        vi.mocked(sendHtmlEmailWithOpenTracking).mockImplementationOnce(
          async () => {
            h.sends += 1;
            throw new Error("stopped after the provider accepted");
          },
        );
        await untilDone(f);
        expect(h.sends).toBe(1);
        expectFinishedWithReports(f);
      });
    });

    describe("stopping from outside", () => {
      it("takes the waiting letter back and ends the run when the workflow is switched off", async () => {
        const f = await setup();
        await begin(f);
        runnerHooks.after = (p) => {
          if (p === "hold") {
            const w = f.engine.workflow(f.personId, "wf1");
            if (w) w.state = "off";
          }
        };
        await untilDone(f);
        expect(h.sends).toBe(0);
        const run = f.engine.runsOf(f.personId)[0];
        expect(run.finished).toBe(true);
        expect(run.reports).toContainEqual({
          id: "s1",
          status: "skipped",
          code: "switched_off",
        });
        expect(h.pushes).toHaveLength(0);
      });

      it("puts the wait for the OK on the sending step, not on the step before it", async () => {
        const f = await setup();
        await begin(f);
        const w = f.engine.workflow(f.personId, "wf1");
        if (w) {
          w.confirmed = false;
          w.state = "needs_confirmation";
        }
        await untilDone(f);
        expect(h.sends).toBe(0);
        expect(h.archived).toBe(0);
        const { reports } = f.engine.runsOf(f.personId)[0];
        expect(reports).toContainEqual({
          id: "s1",
          status: "skipped",
          code: "needs_confirmation",
        });
        expect(reports).toContainEqual({
          id: "s0",
          status: "skipped",
          code: "not_reached",
        });
      });

      it("ends the run when the workflow is deleted, with no letter", async () => {
        const f = await setup();
        await begin(f);
        runnerHooks.after = (p) => {
          if (p === "hold") f.engine.remove(f.personId, "wf1");
        };
        const row = await untilDone(f);
        expect(row?.finishedAt).not.toBeNull();
        expect(h.sends).toBe(0);
      });

      it("sends no letter and gives one notice when the recipients changed during the hold", async () => {
        const f = await setup();
        await begin(f);
        runnerHooks.after = (p) => {
          if (p === "hold") {
            f.engine.edit(f.personId, "wf1", {
              steps: [steps[0], { ...steps[1], to: ["other@example.com"] }],
            });
          }
        };
        await untilDone(f);
        expect(h.sends).toBe(0);
        expect(
          h.pushes.filter((p) => p.key.includes("needs_confirmation")),
        ).toHaveLength(1);
        expect(h.pushes[0].body).not.toContain("@");
      });

      it("takes the letter back and ends the run when the person is retired", async () => {
        const f = await setup();
        await begin(f);
        runnerHooks.after = async (p) => {
          if (p === "hold") {
            await prisma.enginePerson.update({
              where: { id: f.personId },
              data: { retiredAt: new Date() },
            });
          }
        };
        await untilDone(f);
        expect(h.sends).toBe(0);
        const scheduled = await prisma.scheduledEmail.findMany({
          where: { emailAccountId: f.emailAccountId },
        });
        expect(scheduled.every((s) => s.status === "CANCELLED")).toBe(true);
      });

      describe("the person is gone and taking the letter back fails", () => {
        async function retireAtHold(f: Fixture) {
          await begin(f);
          runnerHooks.after = async (p) => {
            if (p !== "hold") return;
            await prisma.enginePerson.update({
              where: { id: f.personId },
              data: { retiredAt: new Date() },
            });
          };
        }

        async function passesAnHourApart(f: Fixture, count: number) {
          for (let i = 0; i < count; i++) {
            await pass(f).catch(() => undefined);
            vi.setSystemTime(new Date(Date.now() + 61 * MINUTE));
          }
        }

        const letters = (f: Fixture) =>
          prisma.scheduledEmail.findMany({
            where: { emailAccountId: f.emailAccountId },
          });

        it("tries again at once when taking the letter back throws once", async () => {
          const f = await setup();
          await retireAtHold(f);
          await pass(f);
          h.cancelMode = "throw_once";
          const row = await untilDone(f);
          expect(row?.finishedAt).not.toBeNull();
          expect(h.sends).toBe(0);
          expect((await letters(f)).map((s) => s.status)).toEqual([
            "CANCELLED",
          ]);
          expect(readState(await rowOf(f))).toMatchObject({
            phase: "done",
            counts: { letters: 0, answered: [] },
          });
        });

        it("keeps the run open while taking the letter back always throws, and ends it when it works", async () => {
          const f = await setup();
          await retireAtHold(f);
          await pass(f);
          h.cancelMode = "throw";
          await passesAnHourApart(f, 3);
          expect((await rowOf(f)).finishedAt).toBeNull();
          expect((await letters(f)).map((s) => s.status)).not.toContain(
            "CANCELLED",
          );
          h.cancelMode = null;
          const row = await untilDone(f);
          expect(row?.finishedAt).not.toBeNull();
          expect((await letters(f)).map((s) => s.status)).toEqual([
            "CANCELLED",
          ]);
        });

        it("keeps the run open while the answer is too late and the letter waits, and ends it once the letter has left", async () => {
          const f = await setup();
          await retireAtHold(f);
          await pass(f);
          h.cancelMode = "too_late";
          await passesAnHourApart(f, 2);
          expect((await rowOf(f)).finishedAt).toBeNull();
          await prisma.scheduledEmail.updateMany({
            where: { emailAccountId: f.emailAccountId },
            data: { status: "SENT" },
          });
          const row = await untilDone(f);
          expect(row?.finishedAt).not.toBeNull();
          expect((await letters(f)).map((s) => s.status)).toEqual(["SENT"]);
          expect(readState(await rowOf(f))).toMatchObject({
            phase: "done",
            counts: { letters: 1 },
          });
        });
      });

      it("sends no letter after an undo and reports undone", async () => {
        const f = await setup();
        await begin(f);
        runnerHooks.after = async (p) => {
          if (p === "hold") {
            const row = await prisma.workflowRun.findFirstOrThrow({
              where: { personId: f.personId },
            });
            const state = readState(row);
            if (state.phase === "sending") {
              await cancelHeldEmail(f.emailAccountId, state.send.id);
            }
          }
        };
        await untilDone(f);
        expect(h.sends).toBe(0);
        expect(f.engine.runsOf(f.personId)[0].reports).toContainEqual({
          id: "s1",
          status: "skipped",
          code: "undone",
        });
      });

      it("keeps the written text as the run's result when the letter is undone", async () => {
        const f = await setup([
          { id: "s0", do: "draft", instruction: "write" },
          { id: "s1", do: "reply", instruction: "send", to: ["sender"] },
        ]);
        await begin(f);
        runnerHooks.after = async (p) => {
          if (p === "hold") {
            const state = readState(
              await prisma.workflowRun.findFirstOrThrow({
                where: { personId: f.personId },
              }),
            );
            if (state.phase === "sending") {
              await cancelHeldEmail(f.emailAccountId, state.send.id);
            }
          }
        };
        await untilDone(f);
        expect(h.sends).toBe(0);
        const saved = await prisma.savedOutput.findMany({
          where: { userId: f.user.id },
        });
        expect(saved).toHaveLength(1);
        expect(saved[0].text).toBe("Thanks.");
        expect(JSON.stringify((await rowOf(f)).state)).not.toContain("Thanks.");
      });

      it("finishes and reports the run when its result cannot be saved", async () => {
        h.saveFails = true;
        const f = await setup([
          { id: "s0", do: "draft", instruction: "write" },
          { id: "s1", do: "reply", instruction: "send", to: ["sender"] },
        ]);
        await begin(f);
        runnerHooks.after = async (p) => {
          if (p === "hold") {
            const state = readState(
              await prisma.workflowRun.findFirstOrThrow({
                where: { personId: f.personId },
              }),
            );
            if (state.phase === "sending") {
              await cancelHeldEmail(f.emailAccountId, state.send.id);
            }
          }
        };

        await untilDone(f);

        expect(f.engine.runsOf(f.personId)[0].finished).toBe(true);
        expect(
          await prisma.savedOutput.count({ where: { userId: f.user.id } }),
        ).toBe(0);
        expect(JSON.stringify((await rowOf(f)).state)).not.toContain("Thanks.");
      });

      it("lets a run by hand that is unconfirmed run, but never send", async () => {
        const f = await setup();
        const w = f.engine.workflow(f.personId, "wf1");
        if (w) {
          w.confirmed = false;
          w.state = "needs_confirmation";
        }
        expect(await begin(f, { byHand: true })).toBe("started");
        await untilDone(f);
        expect(h.sends).toBe(0);
        expect(h.archived).toBe(0);
      });
    });

    describe("trouble before the first step", () => {
      it("counts a failing read of the day's numbers as a try and gives up in the end, starting nothing", async () => {
        const f = await setup();
        await begin(f);
        h.countFails = true;
        const row = await untilDone(f);
        expect(row?.finishedAt).not.toBeNull();
        expect(h.sends).toBe(0);
        expect(h.archived).toBe(0);
        expect(readState(await rowOf(f)).phase).toBe("done");
      });

      it("keeps a run open when the person could not be read, however many tries it had", async () => {
        const f = await setup();
        await begin(f);
        await pass(f);
        const row = await rowOf(f);
        await prisma.workflowRun.update({
          where: { id: row.id },
          data: { tries: 5, nextTryAt: new Date(), leaseUntil: null },
        });
        h.personFails = true;
        await pass(f);
        const after = await rowOf(f);
        expect(after.finishedAt).toBeNull();
        expect(after.nextTryAt.getTime()).toBeGreaterThan(
          Date.now() + 30 * 60_000,
        );
      });

      it("still counts and reports a letter that left when the state can't be read", async () => {
        const f = await setup();
        await begin(f);
        await pass(f);
        const before = await rowOf(f);
        expect(readState(before).phase).toBe("sending");
        await prisma.workflowRun.update({
          where: { id: before.id },
          data: { state: { ...(before.state as object), phase: "zzz" } },
        });
        await prisma.scheduledEmail.updateMany({
          where: { emailAccountId: f.emailAccountId },
          data: { status: "SENT" },
        });
        const row = await untilDone(f);
        expect(row?.finishedAt).not.toBeNull();
        expect(readState(await rowOf(f))).toMatchObject({
          phase: "done",
          counts: { letters: 1 },
        });
        expect(f.engine.runsOf(f.personId)[0].reports).toContainEqual({
          id: "s1",
          status: "done",
        });
      });

      it("ends a run whose state can't be read with gave_up, after taking back its letter", async () => {
        const f = await setup();
        await begin(f);
        await pass(f);
        const before = await rowOf(f);
        expect(readState(before).phase).toBe("sending");
        await prisma.workflowRun.update({
          where: { id: before.id },
          data: { state: { ...(before.state as object), phase: "zzz" } },
        });
        const row = await untilDone(f);
        expect(row?.finishedAt).not.toBeNull();
        expect(readState(await rowOf(f)).phase).toBe("done");
        expect(h.sends).toBe(0);
        const scheduled = await prisma.scheduledEmail.findMany({
          where: { emailAccountId: f.emailAccountId },
        });
        expect(scheduled.map((x) => x.status)).toEqual(["CANCELLED"]);
        expect(f.engine.runsOf(f.personId)[0].finished).toBe(true);
      });
    });

    describe("trouble", () => {
      it("starts and sends nothing while the engine does not answer, and closes the run in the end", async () => {
        const f = await setup();
        f.engine.hooks.down = true;
        expect(await begin(f)).toBe("retry");
        await untilDone(f, 60);
        expect(h.sends).toBe(0);
        expect(f.engine.runsOf(f.personId)).toHaveLength(0);
        expect(h.pushes.filter((p) => p.key.includes("gave_up"))).toHaveLength(
          1,
        );
      });

      it("goes on later when the engine answers again", async () => {
        const f = await setup();
        f.engine.hooks.down = true;
        await begin(f);
        vi.setSystemTime(new Date(Date.now() + 6 * MINUTE));
        f.engine.hooks.down = false;
        await untilDone(f);
        expect(h.sends).toBe(1);
        expectFinishedWithReports(f);
      });

      it("keeps the letter limit: skipped daily_limit with one notice, another person not slowed", async () => {
        const a = await setup();
        const b = await setup();
        await prisma.workflowRun.create({
          data: {
            personId: a.personId,
            userId: a.user.id,
            workflowId: "old",
            runKey: "old-run",
            nextTryAt: new Date(),
            createdAt: new Date(),
            finishedAt: new Date(),
            state: {
              phase: "done",
              counts: { letters: 100, modelCalls: 0, answered: [] },
            },
          },
        });
        h.engine = a.engine as never;
        await begin(a);
        await untilDone(a);
        expect(h.sends).toBe(0);
        expect(a.engine.runsOf(a.personId)[0].reports).toContainEqual({
          id: "s1",
          status: "skipped",
          code: "daily_limit",
        });
        expect(
          h.pushes.filter((p) => p.key.includes("daily_limit")),
        ).toHaveLength(1);
        h.engine = b.engine as never;
        await begin(b);
        await untilDone(b);
        expect(h.sends).toBe(1);
      });
    });
  },
);
