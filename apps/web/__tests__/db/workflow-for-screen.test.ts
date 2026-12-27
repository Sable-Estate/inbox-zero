import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  off: false,
  engine: null as null | {
    api: Record<string, (...args: never[]) => Promise<unknown>>;
  },
}));

vi.mock("server-only", () => ({}));
vi.mock("@/utils/engine/config", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/utils/engine/config")>()),
  getEngineConfig: () =>
    h.off ? null : { url: "http://engine.test", key: "k" },
}));
vi.mock("@/utils/engine/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/utils/engine/client")>()),
  readWorkflow: (...args: never[]) => h.engine?.api.readWorkflow(...args),
  startWorkflowRun: (...args: never[]) =>
    h.engine?.api.startWorkflowRun(...args),
}));

import prisma from "@/utils/prisma";
import { findScheduledEmail } from "@/utils/scheduled-email/service";
import {
  hasWaitingMail,
  startWorkflowByHand,
  stopWorkflow,
  undoWorkflowSend,
} from "@/utils/workflows/runner/for-screen";
import { createFakeEngine } from "@/utils/workflows/runner/test-support/fake-engine";
import type { WorkflowStep } from "@/utils/engine/workflow-types";

vi.setConfig({ testTimeout: 60_000 });

const suffix = Math.random().toString(36).slice(2, 8);
const users: string[] = [];
let seq = 0;

type Person = Awaited<ReturnType<typeof seedPerson>>;

async function seedPerson(label: string) {
  seq += 1;
  const email = `wfscreen-${label}-${seq}-${suffix}@example.com`;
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
  const personId = `person-${label}-${seq}-${suffix}`;
  await prisma.enginePerson.create({
    data: { id: personId, userId: user.id, orgId: "org1" },
  });
  return {
    userId: user.id,
    emailAccountId: emailAccount.id,
    personId,
    email,
  };
}

const sendStep = (): WorkflowStep => ({
  id: "s1",
  do: "reply",
  instruction: "answer politely",
  to: ["sender"],
});

// A run that is sending, with its letter held for undo.
async function seedHeldLetter(
  person: Person,
  workflowId: string,
  n = 1,
  stage: "saved" | "held" = "held",
) {
  const id = `00000000-0000-4000-8000-00000000000${n}`;
  const run = await prisma.workflowRun.create({
    data: {
      personId: person.personId,
      userId: person.userId,
      workflowId,
      runKey: `k-${n}-${suffix}`,
      engineRunId: `run-held-${n}-${suffix}`,
      state: {
        phase: "sending",
        ctx: {
          steps: [],
          outgoingHash: null,
          trigger: null,
          items: [],
          texts: {},
          draft: null,
          cursor: 0,
          reports: [],
          started: [],
          modelCalls: 0,
          letters: 0,
          answered: [],
        },
        send: {
          stepId: "s1",
          id,
          letter: {
            kind: "send",
            emailAccountId: person.emailAccountId,
            provider: "google",
            threadId: null,
            messageIds: [],
            recipients: [],
            email: {
              to: "x@example.com",
              subject: "S",
              messageHtml: "<p>x</p>",
            },
            conversationKey: null,
          },
          stage,
          waitUntil:
            stage === "held"
              ? new Date(Date.now() + 10_000).toISOString()
              : null,
        },
      },
      nextTryAt: new Date(Date.now() + 10_000),
    },
  });
  if (stage === "saved") return { run, id };
  await prisma.scheduledEmail.create({
    data: {
      emailAccountId: person.emailAccountId,
      clientMutationId: id,
      payloadHash: "h",
      payload: { to: "x@example.com" },
      sendAt: new Date(Date.now() + 10_000),
      heldForUndo: true,
    },
  });
  return { run, id };
}

function engineWith(person: Person, workflowId: string) {
  const engine = createFakeEngine();
  engine.put(person.personId, { id: workflowId, steps: [sendStep()] });
  h.engine = engine as never;
  return engine;
}

beforeEach(() => {
  h.engine = null;
  h.off = false;
});

afterAll(async () => {
  await prisma.user.deleteMany({ where: { id: { in: users } } });
  await prisma.enginePerson.deleteMany({
    where: { userId: { in: users } },
  });
});

describe.skipIf(!process.env.RUN_DB_TESTS)("startWorkflowByHand", () => {
  it("starts one run, also when the same click arrives twice", async () => {
    const a = await seedPerson("a");
    const engine = engineWith(a, "wf1");
    const input = { userId: a.userId, workflowId: "wf1", clickId: "click-1" };

    const [first, second] = await Promise.all([
      startWorkflowByHand(input),
      startWorkflowByHand(input),
    ]);
    const third = await startWorkflowByHand(input);

    expect(first).toMatchObject({ runId: expect.any(String) });
    expect(second).toEqual(first);
    expect(third).toEqual(first);
    expect(engine.runsOf(a.personId)).toHaveLength(1);
    const rows = await prisma.workflowRun.findMany({
      where: { userId: a.userId },
    });
    expect(rows).toHaveLength(1);
    expect(rows[0].byHand).toBe(true);
    expect(rows[0].runKey).toBe("hand:click-1");
  });

  it("a press from another window opens the run by hand that is still open", async () => {
    const a = await seedPerson("a");
    const engine = engineWith(a, "wf1");
    const first = await startWorkflowByHand({
      userId: a.userId,
      workflowId: "wf1",
      clickId: "c1",
    });
    const second = await startWorkflowByHand({
      userId: a.userId,
      workflowId: "wf1",
      clickId: "c2",
    });
    expect(second).toEqual(first);
    expect(engine.runsOf(a.personId)).toHaveLength(1);
    expect(
      await prisma.workflowRun.count({ where: { userId: a.userId } }),
    ).toBe(1);
  });

  it("two presses at the same moment, with different click ids, make one run and both open it", async () => {
    const a = await seedPerson("a");
    const engine = engineWith(a, "wf1");

    const [first, second] = await Promise.all([
      startWorkflowByHand({
        userId: a.userId,
        workflowId: "wf1",
        clickId: "window-1",
      }),
      startWorkflowByHand({
        userId: a.userId,
        workflowId: "wf1",
        clickId: "window-2",
      }),
    ]);

    expect(first).toMatchObject({ runId: expect.any(String) });
    expect(second).toEqual(first);
    expect(engine.runsOf(a.personId)).toHaveLength(1);
    expect(
      await prisma.workflowRun.count({ where: { userId: a.userId } }),
    ).toBe(1);
  });

  it("takes over a run by hand that stopped while starting, whatever the click id", async () => {
    const a = await seedPerson("a");
    const engine = engineWith(a, "wf1");
    await prisma.workflowRun.create({
      data: {
        personId: a.personId,
        userId: a.userId,
        workflowId: "wf1",
        runKey: "hand:window-1",
        byHand: true,
        state: { phase: "starting", skip: null },
        nextTryAt: new Date(),
      },
    });

    const result = await startWorkflowByHand({
      userId: a.userId,
      workflowId: "wf1",
      clickId: "window-2",
    });

    expect(result).toMatchObject({ runId: expect.any(String) });
    const rows = await prisma.workflowRun.findMany({
      where: { userId: a.userId },
    });
    expect(rows).toHaveLength(1);
    expect(rows[0].runKey).toBe("hand:window-1");
    expect(rows[0].engineRunId).toBe((result as { runId: string }).runId);
    expect(engine.runsOf(a.personId)).toHaveLength(1);
  });

  it("the same click again after its run has finished opens that run", async () => {
    const a = await seedPerson("a");
    const engine = engineWith(a, "wf1");
    const first = await startWorkflowByHand({
      userId: a.userId,
      workflowId: "wf1",
      clickId: "c1",
    });
    await prisma.workflowRun.updateMany({
      where: { userId: a.userId },
      data: { finishedAt: new Date() },
    });

    const again = await startWorkflowByHand({
      userId: a.userId,
      workflowId: "wf1",
      clickId: "c1",
    });

    expect(again).toEqual(first);
    expect(engine.runsOf(a.personId)).toHaveLength(1);
  });

  it("a press after the run has finished starts a new run", async () => {
    const a = await seedPerson("a");
    const engine = engineWith(a, "wf1");
    await startWorkflowByHand({
      userId: a.userId,
      workflowId: "wf1",
      clickId: "c1",
    });
    await prisma.workflowRun.updateMany({
      where: { userId: a.userId },
      data: { finishedAt: new Date() },
    });
    await startWorkflowByHand({
      userId: a.userId,
      workflowId: "wf1",
      clickId: "c2",
    });
    expect(engine.runsOf(a.personId)).toHaveLength(2);
  });

  it("starts nothing for another person's workflow", async () => {
    const a = await seedPerson("a");
    const b = await seedPerson("b");
    const engine = engineWith(a, "wf1");

    const result = await startWorkflowByHand({
      userId: b.userId,
      workflowId: "wf1",
      clickId: "click-x",
    });

    expect(result).toEqual({ problem: "gone" });
    expect(engine.runsOf(a.personId)).toHaveLength(0);
    expect(
      await prisma.workflowRun.count({ where: { userId: b.userId } }),
    ).toBe(0);
  });

  it("starts nothing and leaves no row when the engine does not answer", async () => {
    const a = await seedPerson("a");
    const engine = engineWith(a, "wf1");
    engine.hooks.down = true;

    const result = await startWorkflowByHand({
      userId: a.userId,
      workflowId: "wf1",
      clickId: "click-d",
    });

    expect(result).toEqual({ problem: "unreachable" });
    expect(
      await prisma.workflowRun.count({ where: { userId: a.userId } }),
    ).toBe(0);
  });

  it("answers that it is starting, never that nothing was started, to a second press while the first is at work", async () => {
    const a = await seedPerson("a");
    engineWith(a, "wf1");
    await prisma.workflowRun.create({
      data: {
        personId: a.personId,
        userId: a.userId,
        workflowId: "wf1",
        runKey: "hand:click-s",
        byHand: true,
        state: { phase: "starting", skip: null },
        nextTryAt: new Date(),
        leaseUntil: new Date(Date.now() + 5 * 60_000),
      },
    });
    expect(
      await startWorkflowByHand({
        userId: a.userId,
        workflowId: "wf1",
        clickId: "click-s",
      }),
    ).toEqual({ problem: "starting" });
  }, 40_000);

  it("takes over a start whose lease runs out while the press waits", async () => {
    const a = await seedPerson("a");
    const engine = engineWith(a, "wf1");
    await prisma.workflowRun.create({
      data: {
        personId: a.personId,
        userId: a.userId,
        workflowId: "wf1",
        runKey: "hand:click-w",
        byHand: true,
        state: { phase: "starting", skip: null },
        nextTryAt: new Date(),
        leaseUntil: new Date(Date.now() + 1500),
      },
    });
    const began = Date.now();
    const result = await startWorkflowByHand({
      userId: a.userId,
      workflowId: "wf1",
      clickId: "click-w",
    });
    expect(result).toMatchObject({ runId: expect.any(String) });
    expect(Date.now() - began).toBeLessThan(10_000);
    expect(engine.runsOf(a.personId)).toHaveLength(1);
  }, 40_000);

  it("starts nothing when the engine is switched off", async () => {
    const a = await seedPerson("a");
    const engine = engineWith(a, "wf1");
    h.off = true;
    expect(
      await startWorkflowByHand({
        userId: a.userId,
        workflowId: "wf1",
        clickId: "c-off",
      }),
    ).toEqual({ problem: "off" });
    expect(engine.runsOf(a.personId)).toHaveLength(0);
    expect(
      await prisma.workflowRun.count({ where: { userId: a.userId } }),
    ).toBe(0);
  });

  it("starts nothing for a person without an engine record", async () => {
    const user = await prisma.user.create({
      data: { email: `wfscreen-none-${suffix}@example.com` },
    });
    users.push(user.id);
    engineWith(await seedPerson("a"), "wf1");
    expect(
      await startWorkflowByHand({
        userId: user.id,
        workflowId: "wf1",
        clickId: "c",
      }),
    ).toEqual({ problem: "not_started" });
  });
});

describe.skipIf(!process.env.RUN_DB_TESTS)("stopWorkflow", () => {
  it("takes the waiting letter back, and a second call changes nothing", async () => {
    const a = await seedPerson("a");
    const { id } = await seedHeldLetter(a, "wf1");

    await stopWorkflow({ userId: a.userId, workflowId: "wf1" });
    const first = await findScheduledEmail(a.emailAccountId, id);
    expect(first?.status).toBe("CANCELLED");

    await stopWorkflow({ userId: a.userId, workflowId: "wf1" });
    const second = await findScheduledEmail(a.emailAccountId, id);
    expect(second?.status).toBe("CANCELLED");
    expect(second?.updatedAt).toEqual(first?.updatedAt);
    expect(await hasWaitingMail({ userId: a.userId, workflowId: "wf1" })).toBe(
      false,
    );
  });

  it("does not touch another person's letter or another workflow", async () => {
    const a = await seedPerson("a");
    const b = await seedPerson("b");
    const held = await seedHeldLetter(a, "wf1");
    const other = await seedHeldLetter(a, "wf2", 2);

    await stopWorkflow({ userId: b.userId, workflowId: "wf1" });
    await stopWorkflow({ userId: a.userId, workflowId: "wf3" });

    expect((await findScheduledEmail(a.emailAccountId, held.id))?.status).toBe(
      "PENDING",
    );
    expect((await findScheduledEmail(a.emailAccountId, other.id))?.status).toBe(
      "PENDING",
    );
  });

  it("marks a letter that is saved but not yet held as cancelled, so it is never held", async () => {
    const a = await seedPerson("a");
    const { id } = await seedHeldLetter(a, "wf1", 1, "saved");
    await stopWorkflow({ userId: a.userId, workflowId: "wf1" });
    expect((await findScheduledEmail(a.emailAccountId, id))?.status).toBe(
      "CANCELLED",
    );
    expect(await hasWaitingMail({ userId: a.userId, workflowId: "wf1" })).toBe(
      false,
    );
  });

  it("still takes the other letters back when one cancel fails", async () => {
    const a = await seedPerson("a");
    const first = await seedHeldLetter(a, "wf1", 1);
    const second = await seedHeldLetter(a, "wf1", 2);
    const real = prisma.scheduledEmail.updateMany.bind(prisma.scheduledEmail);
    const spy = vi
      .spyOn(prisma.scheduledEmail, "updateMany")
      .mockImplementationOnce((() =>
        Promise.reject(new Error("down"))) as never)
      .mockImplementation(real as never);
    await expect(
      stopWorkflow({ userId: a.userId, workflowId: "wf1" }),
    ).rejects.toThrow("down");
    spy.mockRestore();
    const statuses = await Promise.all(
      [first.id, second.id].map(
        async (id) => (await findScheduledEmail(a.emailAccountId, id))?.status,
      ),
    );
    expect(statuses.filter((s) => s === "CANCELLED")).toHaveLength(1);
  });

  it("leaves a letter that is already on its way", async () => {
    const a = await seedPerson("a");
    const { id } = await seedHeldLetter(a, "wf1");
    await prisma.scheduledEmail.updateMany({
      where: { emailAccountId: a.emailAccountId, clientMutationId: id },
      data: { status: "SENT" },
    });
    await stopWorkflow({ userId: a.userId, workflowId: "wf1" });
    expect((await findScheduledEmail(a.emailAccountId, id))?.status).toBe(
      "SENT",
    );
  });
});

describe.skipIf(!process.env.RUN_DB_TESTS)("hasWaitingMail", () => {
  it("is true only for a held letter of this person and workflow", async () => {
    const a = await seedPerson("a");
    const b = await seedPerson("b");
    await seedHeldLetter(a, "wf1");

    expect(await hasWaitingMail({ userId: a.userId, workflowId: "wf1" })).toBe(
      true,
    );
    expect(await hasWaitingMail({ userId: b.userId, workflowId: "wf1" })).toBe(
      false,
    );
    expect(await hasWaitingMail({ userId: a.userId, workflowId: "wf2" })).toBe(
      false,
    );
  });

  it("is false once the letter has gone or the run has finished", async () => {
    const a = await seedPerson("a");
    const { run, id } = await seedHeldLetter(a, "wf1");
    await prisma.scheduledEmail.updateMany({
      where: { emailAccountId: a.emailAccountId, clientMutationId: id },
      data: { status: "SENT" },
    });
    expect(await hasWaitingMail({ userId: a.userId, workflowId: "wf1" })).toBe(
      false,
    );
    await prisma.scheduledEmail.updateMany({
      where: { emailAccountId: a.emailAccountId, clientMutationId: id },
      data: { status: "PENDING" },
    });
    await prisma.workflowRun.update({
      where: { id: run.id },
      data: { finishedAt: new Date() },
    });
    expect(await hasWaitingMail({ userId: a.userId, workflowId: "wf1" })).toBe(
      false,
    );
  });
});

describe.skipIf(!process.env.RUN_DB_TESTS)("undoWorkflowSend", () => {
  it("takes a held letter back", async () => {
    const a = await seedPerson("a");
    const { run, id } = await seedHeldLetter(a, "wf1");

    const answer = await undoWorkflowSend({
      userId: a.userId,
      runId: run.engineRunId as string,
      stepId: "s1",
    });

    expect(answer).toBe("cancelled");
    expect((await findScheduledEmail(a.emailAccountId, id))?.status).toBe(
      "CANCELLED",
    );
  });

  it("takes a letter back that is saved but not yet held", async () => {
    const a = await seedPerson("a");
    const { run, id } = await seedHeldLetter(a, "wf1", 1, "saved");
    expect(
      await undoWorkflowSend({
        userId: a.userId,
        runId: run.engineRunId as string,
        stepId: "s1",
      }),
    ).toBe("cancelled");
    expect((await findScheduledEmail(a.emailAccountId, id))?.status).toBe(
      "CANCELLED",
    );
  });

  it("tells another person nothing and cancels nothing", async () => {
    const a = await seedPerson("a");
    const b = await seedPerson("b");
    const { run, id } = await seedHeldLetter(a, "wf1");

    const answer = await undoWorkflowSend({
      userId: b.userId,
      runId: run.engineRunId as string,
      stepId: "s1",
    });

    expect(answer).toBe("too_late");
    expect((await findScheduledEmail(a.emailAccountId, id))?.status).toBe(
      "PENDING",
    );
  });

  it("answers too late for an unknown run, a wrong step or a letter that left", async () => {
    const a = await seedPerson("a");
    const { run, id } = await seedHeldLetter(a, "wf1");

    expect(
      await undoWorkflowSend({
        userId: a.userId,
        runId: "run-unknown",
        stepId: "s1",
      }),
    ).toBe("too_late");
    expect(
      await undoWorkflowSend({
        userId: a.userId,
        runId: run.engineRunId as string,
        stepId: "other",
      }),
    ).toBe("too_late");

    await prisma.scheduledEmail.updateMany({
      where: { emailAccountId: a.emailAccountId, clientMutationId: id },
      data: { status: "SENT" },
    });
    expect(
      await undoWorkflowSend({
        userId: a.userId,
        runId: run.engineRunId as string,
        stepId: "s1",
      }),
    ).toBe("too_late");
  });

  it("at the same moment as the sending: exactly one answer, and the letter fits it", async () => {
    for (let round = 1; round <= 5; round++) {
      const a = await seedPerson(`race${round}`);
      const { run, id } = await seedHeldLetter(a, "wf1", round);

      const [answer] = await Promise.all([
        undoWorkflowSend({
          userId: a.userId,
          runId: run.engineRunId as string,
          stepId: "s1",
        }),
        prisma.scheduledEmail.updateMany({
          where: {
            emailAccountId: a.emailAccountId,
            clientMutationId: id,
            status: "PENDING",
          },
          data: { status: "SENT" },
        }),
      ]);

      const status = (await findScheduledEmail(a.emailAccountId, id))?.status;
      expect(answer === "cancelled" ? status : answer).toBe(
        answer === "cancelled" ? "CANCELLED" : "too_late",
      );
      if (answer === "too_late") expect(status).toBe("SENT");
    }
  });
});
