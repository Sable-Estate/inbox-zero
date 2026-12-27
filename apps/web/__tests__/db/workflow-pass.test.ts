import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  sends: 0,
  failNextSend: null as null | Error,
  redis: new Map<string, unknown>(),
  mails: new Map<string, Record<string, unknown> | null>(),
  pushes: [] as { key: string; title: string; body: string }[],
  archived: 0,
  engineOn: true,
  found: new Map<string, Record<string, unknown>[]>(),
  listFails: new Set<string>(),
  listForbidden: new Set<string>(),
  listWaitMs: 0,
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
vi.mock("@/utils/engine/client", async (importOriginal) => {
  const call =
    (name: string) =>
    (...args: never[]) =>
      h.engine?.api[name](...args);
  return {
    ...(await importOriginal<typeof import("@/utils/engine/client")>()),
    listWorkflows: async (subject: { personId: string }) => {
      if (h.listForbidden.has(subject.personId)) {
        throw new EngineHttpError(403, "person_forbidden");
      }
      if (h.listFails.has(subject.personId)) {
        vi.setSystemTime(new Date(Date.now() + h.listWaitMs));
        throw new Error("boom");
      }
      return h.engine?.api.listWorkflows(subject as never);
    },
    startWorkflowRun: call("startWorkflowRun"),
    claimWorkflowStep: call("claimWorkflowStep"),
    readWorkflow: call("readWorkflow"),
    reportWorkflowRun: call("reportWorkflowRun"),
  };
});
vi.mock("@/utils/engine/config", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/utils/engine/config")>()),
  getEngineConfig: () =>
    h.engineOn
      ? { url: "http://engine.test", serviceKey: "k", claimKey: "c" }
      : null,
}));
vi.mock("@/utils/engine/search", () => ({
  searchEngine: vi.fn(async (userId: string) => ({
    items: h.found.get(userId) ?? [],
    next_cursor: null,
  })),
}));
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

import { EngineHttpError } from "@/utils/engine/client";
import { createScopedLogger } from "@/utils/logger";
import prisma from "@/utils/prisma";
import { runnerHooks } from "@/utils/workflows/runner/hooks";
import { runWorkflowPass } from "@/utils/workflows/runner/pass";
import { createFakeEngine } from "@/utils/workflows/runner/test-support/fake-engine";
import type { WorkflowStep } from "@/utils/engine/workflow-types";

vi.setConfig({ testTimeout: 90_000 });

const suffix = Math.random().toString(36).slice(2, 8);
const SECOND = 1000;
const MINUTE = 60 * SECOND;
const logger = createScopedLogger("workflow-pass-test");
const users: string[] = [];
const people: string[] = [];
let seq = 0;

const steps: WorkflowStep[] = [
  { id: "s0", do: "archive", instruction: "archive it" },
  { id: "s1", do: "reply", instruction: "answer politely", to: ["sender"] },
];
const newItem = { type: "new_item", match: { sources: ["gmail"] } };

async function addPerson(engine: ReturnType<typeof createFakeEngine>) {
  seq += 1;
  const personId = `pass-person-${seq}-${suffix}`;
  const email = `wfpass-${seq}-${suffix}@example.com`;
  const user = await prisma.user.create({ data: { email } });
  users.push(user.id);
  people.push(personId);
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
  const connectionId = `conn-${seq}-${suffix}`;
  await prisma.engineConnection.create({
    data: {
      id: connectionId,
      personId,
      source: "gmail",
      sourceRowId: emailAccount.id,
      accountHash: "h",
      epoch: "e",
      nextFullListAt: new Date(),
    },
  });
  engine.put(personId, {
    id: "wf1",
    name: "Answer invoices",
    trigger: newItem,
    steps,
    outgoing: true,
  });
  return {
    personId,
    userId: user.id,
    emailAccountId: emailAccount.id,
    connectionId,
    itemId: `m-${seq}-${suffix}`,
  };
}

type Person = Awaited<ReturnType<typeof addPerson>>;

// A mail that arrives `afterMs` from now.
function deliver(p: Person, afterMs: number) {
  const sentAt = new Date(Date.now() + afterMs).toISOString();
  h.found.set(p.userId, [
    {
      connection_id: p.connectionId,
      item_id: p.itemId,
      kind: "email",
      source: "gmail",
      title: "Invoice",
      dates: { sent_at: sentAt },
      container: { thread: "t1" },
      people: [{ role: "from", address: "anna@example.com", name: "Anna" }],
    },
  ]);
  h.mails.set(p.itemId, {
    id: p.itemId,
    threadId: "t1",
    headers: {
      from: "Anna <anna@example.com>",
      to: "me@example.com",
      subject: "Invoice",
      "message-id": `<${p.itemId}@example.com>`,
    },
  });
}

function foundItem(p: Person, itemId: string, sentAt: string) {
  h.mails.set(itemId, {
    id: itemId,
    threadId: `t-${itemId}`,
    headers: {
      from: "Anna <anna@example.com>",
      to: "me@example.com",
      subject: "Invoice",
      "message-id": `<${itemId}@example.com>`,
    },
  });
  return {
    connection_id: p.connectionId,
    item_id: itemId,
    kind: "email",
    source: "gmail",
    title: "Invoice",
    dates: { sent_at: sentAt },
    container: { thread: `t-${itemId}` },
    people: [{ role: "from", address: "anna@example.com", name: "Anna" }],
  };
}

const pass = () => runWorkflowPass({ now: new Date(), logger });
const move = (ms: number) => vi.setSystemTime(new Date(Date.now() + ms));
const runsOf = (p: Person) =>
  prisma.workflowRun.findMany({ where: { personId: p.personId } });

async function untilFinished(p: Person, max = 40) {
  for (let i = 0; i < max; i++) {
    const rows = await runsOf(p);
    if (rows.length && rows.every((r) => r.finishedAt)) return rows;
    move(3 * SECOND);
    await pass();
  }
  throw new Error("the runs did not finish");
}

// Passes until the letter is saved and waits its 10 seconds.
async function untilHeld(p: Person, max = 20) {
  for (let i = 0; i < max; i++) {
    const [row] = await runsOf(p);
    if ((row?.state as { phase?: string } | undefined)?.phase === "sending") {
      return;
    }
    move(3 * SECOND);
    await pass();
  }
  throw new Error("no letter was held");
}

// First pass looks only; the mail comes after it and is found by the next.
async function ready(engine: ReturnType<typeof createFakeEngine>) {
  const p = await addPerson(engine);
  await pass();
  move(MINUTE);
  deliver(p, -30 * SECOND);
  return p;
}

// Several people: one first pass for all, then the mail of each comes.
async function readyAll(
  engine: ReturnType<typeof createFakeEngine>,
  count: number,
) {
  const all: Person[] = [];
  for (let i = 0; i < count; i++) all.push(await addPerson(engine));
  await pass();
  move(MINUTE);
  for (const p of all) deliver(p, -30 * SECOND);
  return all;
}

describe.skipIf(!process.env.RUN_DB_TESTS)("Workflow minute pass", () => {
  let engine: ReturnType<typeof createFakeEngine>;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date());
    engine = createFakeEngine();
    h.engine = engine as never;
    h.engineOn = true;
    h.sends = 0;
    h.archived = 0;
    h.failNextSend = null;
    h.pushes = [];
    h.found.clear();
    h.listFails.clear();
    h.listWaitMs = 0;
    h.redis.clear();
    h.mails = new Map();
    runnerHooks.after = () => undefined;
  });

  afterAll(async () => {
    vi.useRealTimers();
    await prisma.user.deleteMany({ where: { id: { in: users } } });
    await prisma.workflowPass.deleteMany({
      where: { personId: { in: people } },
    });
    await prisma.enginePerson.deleteMany({ where: { id: { in: people } } });
  });

  it("does nothing, and asks nothing, when the engine is off", async () => {
    h.engineOn = false;
    const spy = vi.spyOn(prisma.enginePerson, "findMany");
    const result = await pass();
    expect(result).toEqual({ people: 0, started: 0, advanced: 0, failed: 0 });
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it("starts nothing old on the first pass, then the new mail once", async () => {
    const p = await addPerson(engine);
    deliver(p, -10 * SECOND);
    await pass();
    expect(await runsOf(p)).toHaveLength(0);
    move(MINUTE);
    deliver(p, -30 * SECOND);
    const second = await pass();
    expect(second.started).toBe(1);
    await pass();
    expect(await runsOf(p)).toHaveLength(1);
  });

  it("sends nothing and keeps its place when the engine does not answer", async () => {
    const p = await ready(engine);
    const before = await prisma.workflowPass.findUniqueOrThrow({
      where: { personId: p.personId },
    });
    engine.hooks.down = true;
    const result = await pass();
    expect(result.started).toBe(0);
    expect(result.failed).toBeGreaterThan(0);
    expect(await runsOf(p)).toHaveLength(0);
    const after = await prisma.workflowPass.findUniqueOrThrow({
      where: { personId: p.personId },
    });
    expect(after.lookFrom).toEqual(before.checkedAt);
    engine.hooks.down = false;
    move(MINUTE);
    expect((await pass()).started).toBe(1);
    await untilFinished(p);
    expect(h.sends).toBe(1);
  });

  it("goes on with the next person when one person's look fails", async () => {
    const [a, b] = await readyAll(engine, 2);
    h.listFails.add(a.personId);
    const result = await pass();
    expect(result.failed).toBeGreaterThan(0);
    expect(await runsOf(a)).toHaveLength(0);
    expect(await runsOf(b)).toHaveLength(1);
  });

  it("moves a person whose list failed to the back and starts next time what arrived meanwhile", async () => {
    const p = await ready(engine);
    const before = await prisma.workflowPass.findUniqueOrThrow({
      where: { personId: p.personId },
    });
    h.listFails.add(p.personId);
    move(10 * SECOND);
    const failed = await pass();
    expect(failed.failed).toBeGreaterThan(0);
    expect(await runsOf(p)).toHaveLength(0);
    const after = await prisma.workflowPass.findUniqueOrThrow({
      where: { personId: p.personId },
    });
    expect(after.checkedAt.getTime()).toBeGreaterThan(
      before.checkedAt.getTime(),
    );
    expect(after.since).toEqual(before.since);
    expect(after.leaseUntil).toBeNull();
    h.listFails.clear();
    move(MINUTE);
    expect((await pass()).started).toBe(1);
  });

  it("keeps the place of a person whose list failed when a 403 comes next, and starts the waiting mail once", async () => {
    const p = await ready(engine);
    const before = await prisma.workflowPass.findUniqueOrThrow({
      where: { personId: p.personId },
    });
    move(10 * SECOND);
    deliver(p, -5 * SECOND);

    h.listFails.add(p.personId);
    expect((await pass()).failed).toBeGreaterThan(0);

    h.listFails.clear();
    h.listForbidden.add(p.personId);
    move(MINUTE);
    const forbidden = await pass();
    expect(forbidden.started).toBe(0);
    const during = await prisma.workflowPass.findUniqueOrThrow({
      where: { personId: p.personId },
    });
    expect(during.lookFrom).toEqual(before.checkedAt);
    expect(during.checkedAt.getTime()).toBeGreaterThan(
      before.checkedAt.getTime(),
    );

    h.listForbidden.clear();
    move(MINUTE);
    expect((await pass()).started).toBe(1);
    await pass();
    expect(await runsOf(p)).toHaveLength(1);
  });

  it("goes on with an open run when thirty people with a failing list use up the time", async () => {
    const p = await ready(engine);
    await pass();
    await untilHeld(p);
    for (let i = 0; i < 30; i++) {
      const other = await addPerson(engine);
      h.listFails.add(other.personId);
    }
    h.listWaitMs = 10 * SECOND;
    const [open] = await runsOf(p);
    await prisma.workflowRun.update({
      where: { id: open.id },
      data: { nextTryAt: new Date(Date.now() - SECOND) },
    });
    const result = await runWorkflowPass({
      now: new Date(),
      logger,
      budgetMs: 60 * SECOND,
    });
    expect(result.advanced).toBeGreaterThan(0);
  });

  it("gives no daily limit notice when one look finds more than 20 items", async () => {
    const p = await ready(engine);
    const sentAt = new Date(Date.now() - 30 * SECOND).toISOString();
    h.found.set(
      p.userId,
      Array.from({ length: 25 }, (_, i) => foundItem(p, `many-${i}`, sentAt)),
    );
    const result = await pass();
    expect(result.started).toBe(20);
    expect(
      h.pushes.filter((n) => n.key.startsWith("workflow:daily_limit:")),
    ).toHaveLength(0);
  });

  it("names the workflow in the daily limit notice", async () => {
    const [a] = await readyAll(engine, 1);
    await prisma.workflowRun.createMany({
      data: Array.from({ length: 200 }, (_, i) => ({
        personId: a.personId,
        userId: a.userId,
        workflowId: "old",
        runKey: `old-${i}`,
        state: {
          phase: "done",
          counts: { letters: 0, modelCalls: 0, answered: [] },
        },
        nextTryAt: new Date(),
        finishedAt: new Date(),
      })),
    });
    await pass();
    const keys = h.pushes
      .filter((n) => n.key.startsWith("workflow:daily_limit:"))
      .map((n) => n.key);
    expect(keys).toHaveLength(1);
    expect(keys[0]).toContain(`:${a.personId}:wf1:`);
  });

  it("goes on with the other runs when taking the lease of one run fails, and does not keep it first", async () => {
    const [a, b] = await readyAll(engine, 2);
    await pass();
    const [runA] = await runsOf(a);
    move(15 * SECOND);
    const real = prisma.workflowRun.updateMany.bind(prisma.workflowRun);
    const spy = vi
      .spyOn(prisma.workflowRun, "updateMany")
      .mockImplementation(((args: {
        where?: { id?: string };
        data?: object;
      }) => {
        if (args.where?.id === runA.id && "leaseUntil" in (args.data ?? {})) {
          throw new Error("lease boom");
        }
        return real(args as never);
      }) as never);
    const result = await pass().finally(() => spy.mockRestore());
    expect(result.failed).toBeGreaterThan(0);
    expect(result.advanced).toBeGreaterThan(0);
    const after = await prisma.workflowRun.findUniqueOrThrow({
      where: { id: runA.id },
    });
    expect(after.finishedAt).toBeNull();
    expect(after.nextTryAt.getTime()).toBeGreaterThan(Date.now());
    expect((await runsOf(b))[0].tries).toBe(0);
  });

  it("keeps a run open and later when the person cannot be read for it", async () => {
    const [a, b] = await readyAll(engine, 2);
    await pass();
    move(15 * SECOND);
    const real = prisma.enginePerson.findFirst.bind(prisma.enginePerson);
    const spy = vi
      .spyOn(prisma.enginePerson, "findFirst")
      .mockImplementation(((args: { where?: { id?: string } }) => {
        if (args.where?.id === a.personId) throw new Error("person boom");
        return real(args as never);
      }) as never);
    const result = await pass().finally(() => spy.mockRestore());
    expect(result.advanced).toBeGreaterThan(0);
    const [runA] = await runsOf(a);
    expect(runA.finishedAt).toBeNull();
    expect(runA.tries).toBe(1);
    expect(runA.nextTryAt.getTime()).toBeGreaterThan(Date.now());
    expect((await runsOf(b))[0].tries).toBe(0);
  });

  it("with 20 passes at once makes one run and one letter", async () => {
    const p = await ready(engine);
    await Promise.all(Array.from({ length: 20 }, () => pass()));
    expect(await runsOf(p)).toHaveLength(1);
    await Promise.all(Array.from({ length: 20 }, () => pass()));
    await untilFinished(p);
    expect(h.sends).toBe(1);
    expect(
      engine.calls.filter((c) => c.call === "start" && c.person === p.personId),
    ).toHaveLength(1);
  });

  it("gives one notice for a workflow that needs its OK again, in 10 passes", async () => {
    const p = await ready(engine);
    await pass();
    engine.edit(p.personId, "wf1", {
      steps: [{ id: "s1", do: "reply", instruction: "other", to: ["sender"] }],
    });
    await Promise.all(Array.from({ length: 10 }, () => pass()));
    for (let i = 0; i < 3; i++) await pass();
    const keys = new Set(h.pushes.map((n) => n.key));
    expect(keys.size).toBe(1);
    expect([...keys][0]).toMatch(/^workflow:needs_confirmation:/);
    expect(h.pushes.every((n) => n.title === "Answer invoices")).toBe(true);
  });

  it("stops new runs at 200 a day for one person only", async () => {
    const [a, b] = await readyAll(engine, 2);
    await prisma.workflowRun.createMany({
      data: Array.from({ length: 200 }, (_, i) => ({
        personId: a.personId,
        userId: a.userId,
        workflowId: "old",
        runKey: `old-${i}`,
        state: {
          phase: "done",
          counts: { letters: 0, modelCalls: 0, answered: [] },
        },
        nextTryAt: new Date(),
        finishedAt: new Date(),
      })),
    });
    const result = await pass();
    expect(result.started).toBe(1);
    expect(
      await prisma.workflowRun.count({
        where: { personId: a.personId, workflowId: "wf1" },
      }),
    ).toBe(0);
    await untilFinished(b);
    // The item waits: with room again it starts.
    await prisma.workflowRun.deleteMany({
      where: { personId: a.personId, workflowId: "old" },
    });
    move(MINUTE);
    await pass();
    expect(
      await prisma.workflowRun.count({
        where: { personId: a.personId, workflowId: "wf1" },
      }),
    ).toBe(1);
  });

  it.each([
    ["letters", { letters: 100, modelCalls: 0 }, 1],
    ["model calls", { letters: 0, modelCalls: 500 }, 0],
  ])("sends no letter at the daily limit of %s", async (_name, counts, notices) => {
    const [a, b] = await readyAll(engine, 2);
    await prisma.workflowRun.createMany({
      data: [
        {
          personId: a.personId,
          userId: a.userId,
          workflowId: "old",
          runKey: "old-1",
          state: { phase: "done", counts: { ...counts, answered: [] } },
          nextTryAt: new Date(),
          finishedAt: new Date(),
        },
      ],
    });
    await pass();
    const rowsA = (await untilFinished(a)).filter(
      (r) => r.workflowId === "wf1",
    );
    await untilFinished(b);
    expect(rowsA).toHaveLength(1);
    expect(h.sends).toBe(1);
    expect(
      h.pushes.filter((n) => n.key.startsWith("workflow:daily_limit:")),
    ).toHaveLength(notices);
  });

  it("sends no letter when the workflow is switched off during the 10 seconds", async () => {
    const p = await ready(engine);
    await pass();
    await untilHeld(p);
    engine.edit(p.personId, "wf1", { state: "off" });
    await untilFinished(p);
    expect(h.sends).toBe(0);
  });

  it("sends no letter when the workflow is deleted during the 10 seconds", async () => {
    const p = await ready(engine);
    await pass();
    await untilHeld(p);
    engine.remove(p.personId, "wf1");
    await untilFinished(p);
    expect(h.sends).toBe(0);
  });

  it("sends no letter when the mailbox is unlinked during the 10 seconds", async () => {
    const p = await ready(engine);
    await pass();
    await untilHeld(p);
    await prisma.emailAccount.delete({ where: { id: p.emailAccountId } });
    await untilFinished(p);
    expect(h.sends).toBe(0);
  });

  it("sends no letter when the person leaves during the 10 seconds", async () => {
    const p = await ready(engine);
    await pass();
    await untilHeld(p);
    await prisma.enginePerson.update({
      where: { id: p.personId },
      data: { retiredAt: new Date() },
    });
    await untilFinished(p);
    expect(h.sends).toBe(0);
  });

  it("sends no letter when the user is deleted during the 10 seconds", async () => {
    const p = await ready(engine);
    await pass();
    await untilHeld(p);
    await prisma.user.delete({ where: { id: p.userId } });
    move(15 * SECOND);
    await pass();
    expect(h.sends).toBe(0);
    expect(await runsOf(p)).toHaveLength(0);
  });

  it("stops two workflows that answer each other after one letter each", async () => {
    const [a, b] = await readyAll(engine, 2);
    h.found.delete(b.userId);
    await untilFinished(a);
    expect(h.sends).toBe(1);
    // Each letter reaches the other person as a new mail in the same thread.
    const arrive = (p: Person, id: string) => {
      h.found.set(p.userId, [
        ...(h.found.get(p.userId) ?? []),
        {
          connection_id: p.connectionId,
          item_id: id,
          kind: "email",
          source: "gmail",
          title: "Re",
          dates: { sent_at: new Date(Date.now() + SECOND).toISOString() },
          container: { thread: "t1" },
          people: [{ role: "from", address: "peer@example.com" }],
        },
      ]);
      h.mails.set(id, {
        id,
        threadId: "t1",
        headers: {
          from: "peer@example.com",
          to: "me@example.com",
          subject: "Re",
          "message-id": `<${id}@example.com>`,
        },
      });
    };
    arrive(b, `reply-to-b-${suffix}`);
    await untilFinished(b);
    expect(h.sends).toBe(2);
    arrive(a, `reply-to-a-${suffix}`);
    arrive(b, `again-to-b-${suffix}`);
    for (let i = 0; i < 10; i++) {
      move(20 * SECOND);
      await pass();
    }
    await untilFinished(a);
    await untilFinished(b);
    expect(h.sends).toBe(2);
  });

  it("puts no name, address, instruction or text in a log line", async () => {
    const lines: string[] = [];
    const spies = (["log", "warn", "error"] as const).map((k) =>
      vi.spyOn(console, k).mockImplementation((...a: unknown[]) => {
        lines.push(a.map(String).join(" "));
      }),
    );
    const p = await ready(engine);
    h.listFails.add(p.personId);
    await pass();
    h.listFails.clear();
    engine.hooks.down = true;
    await pass();
    engine.hooks.down = false;
    await untilFinished(p);
    spies.forEach((s) => s.mockRestore());
    const text = lines.join("\n");
    for (const secret of [
      "Answer invoices",
      "anna@example",
      "Anna",
      "answer politely",
      "Invoice",
      "Thanks.",
      "Own subject",
      "boom",
    ]) {
      expect(text).not.toContain(secret);
    }
  });
});
