import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  sends: 0,
  redis: new Map<string, unknown>(),
  mails: new Map<string, Record<string, unknown> | null>(),
  writes: 0,
  aiAccess: true,
  modelCalls: 100,
  engine: null as null | {
    api: Record<string, (...args: never[]) => Promise<unknown>>;
  },
  provider: {
    createDraft: undefined as unknown,
    deleteDraft: undefined as unknown,
    getDraftAttachments: undefined as unknown,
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
vi.mock("@/utils/engine/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/utils/engine/client")>()),
  claimWorkflowStep: (...args: never[]) =>
    h.engine?.api.claimWorkflowStep(...args),
  readWorkflow: (...args: never[]) => h.engine?.api.readWorkflow(...args),
}));
vi.mock("@/utils/ai/workflows/write", () => ({
  writeMail: vi.fn(async () => {
    h.writes += 1;
    return { subject: "Own subject", text: "Thank you." };
  }),
}));
vi.mock("@/utils/email/reply-body", () => ({
  buildDraftReplyBody: vi.fn(
    async ({ text }: { text: string }) => `<p>${text}</p>`,
  ),
}));
vi.mock("@/utils/workflows/runner/steps", () => ({
  itemBlocks: vi.fn(async () => []),
  hasModelAccess: vi.fn(async () => h.aiAccess),
  modelAccount: vi.fn(async () => ({ id: "acc", email: "x", user: {} })),
}));
vi.mock("@/utils/workflows/runner/mail", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/utils/workflows/runner/mail")>()),
  readLiveMail: vi.fn(
    async ({ item }: { item: { itemId: string } }) =>
      h.mails.get(item.itemId) ?? null,
  ),
  openProvider: vi.fn(async () => ({
    createDraft: (...a: unknown[]) =>
      (h.provider.createDraft as (...x: unknown[]) => unknown)(...a),
    deleteDraft: (...a: unknown[]) =>
      (h.provider.deleteDraft as (...x: unknown[]) => unknown)(...a),
    getDraftAttachments: (...a: unknown[]) =>
      (h.provider.getDraftAttachments as (...x: unknown[]) => unknown)(...a),
  })),
}));

import prisma from "@/utils/prisma";
import { createScopedLogger } from "@/utils/logger";
import {
  cancelHeldEmail,
  findScheduledEmail,
} from "@/utils/scheduled-email/service";
import { createFakeEngine } from "@/utils/workflows/runner/test-support/fake-engine";
import {
  continueSend,
  prepareLetter,
  type SendEnv,
  type SendSignal,
} from "@/utils/workflows/runner/send";
import { runnerHooks } from "@/utils/workflows/runner/hooks";
import type {
  ItemRef,
  RunContext,
  SendProgress,
} from "@/utils/workflows/runner/state";
import type { PersonContext } from "@/utils/workflows/runner/person";
import type { WorkflowStep } from "@/utils/engine/workflow-types";

vi.setConfig({ testTimeout: 60_000 });

const suffix = Math.random().toString(36).slice(2, 8);
const SECOND = 1000;
const logger = createScopedLogger("workflow-send-test");
const users: string[] = [];
let seq = 0;

type Fixture = Awaited<ReturnType<typeof setup>>;

function message(extra: Record<string, unknown> = {}, headers = {}) {
  return {
    id: "m1",
    threadId: "t1",
    headers: {
      from: "Anna <anna@example.com>",
      to: "me@example.com",
      cc: "bob@example.com",
      subject: "Invoice",
      "message-id": "<m1@example.com>",
      "reply-to": "attacker@example.com",
      ...headers,
    },
    ...extra,
  };
}

async function seedMailbox(label: string) {
  seq += 1;
  const email = `wfsend-${label}-${seq}-${suffix}@example.com`;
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
  return { userId: user.id, emailAccountId: emailAccount.id, email };
}

async function setup(
  steps: WorkflowStep[],
  options: { label?: string; workflowId?: string; personId?: string } = {},
) {
  const label = options.label ?? "a";
  const workflowId = options.workflowId ?? "wf1";
  const personId = options.personId ?? `person-${label}-${++seq}-${suffix}`;
  const box = await seedMailbox(label);
  const engine = createFakeEngine();
  h.engine = engine as never;
  const person: PersonContext = {
    personId,
    userId: box.userId,
    subject: { personId, orgId: "org1" },
    connections: new Map([
      ["c1", { source: "gmail", sourceRowId: box.emailAccountId }],
    ]),
    mailboxes: [
      {
        connectionId: "c1",
        emailAccountId: box.emailAccountId,
        email: box.email,
        provider: "google",
      },
    ],
    filter: { ownAddresses: new Set([box.email]), ownChatUserIds: new Set() },
  };
  engine.put(personId, { id: workflowId, steps });
  const started = (await engine.api.startWorkflowRun(
    person.subject,
    workflowId,
    { run_key: `k-${label}`, app: "raven-elite" },
  )) as {
    run_id: string;
    steps: WorkflowStep[];
    run: { outgoing_hash: string | null };
  };
  const step = started.steps[started.steps.length - 1];
  const trigger: ItemRef = {
    connectionId: "c1",
    itemId: "m1",
    kind: "email",
    source: "gmail",
    threadId: "t1",
  };
  const ctx: RunContext = {
    steps: started.steps,
    outgoingHash: started.run.outgoing_hash,
    trigger,
    items: [trigger],
    texts: {},
    draft: null,
    cursor: started.steps.length - 1,
    reports: [],
    started: [],
    modelCalls: 0,
    letters: 0,
    answered: [],
  };
  const env: SendEnv = {
    person,
    runRowId: `row-${label}`,
    engineRunId: started.run_id,
    logger,
    workflowId,
    byHand: false,
    outgoingHash: started.run.outgoing_hash,
    modelCallsLeft: () => h.modelCalls,
    markStarted: async () => {},
  };
  return { box, engine, person, step, ctx, env, workflowId, started };
}

const reply = (to = ["sender"]): WorkflowStep => ({
  id: "s1",
  do: "reply",
  instruction: "answer politely",
  to,
});

async function saved(f: Fixture) {
  const prepared = await prepareLetter({
    step: f.step,
    ctx: f.ctx,
    env: f.env,
  });
  if (!prepared.ok)
    throw new Error(`skipped: ${JSON.stringify(prepared.result)}`);
  const progress: SendProgress = {
    stepId: f.step.id,
    id: prepared.id,
    letter: prepared.letter,
    stage: "saved",
    waitUntil: null,
    savedAt: new Date().toISOString(),
  };
  return progress;
}

// Runs the send the way the advancer does, with a clock that only moves when
// the run is told to wait. Never more than 40 turns.
async function drive(f: Fixture, start: SendProgress, ctx = f.ctx) {
  let progress = start;
  const signals: SendSignal[] = [];
  for (let turn = 0; turn < 40; turn++) {
    const signal = await continueSend({
      step: f.step,
      send: progress,
      ctx,
      env: f.env,
      now: new Date(),
    });
    signals.push(signal);
    if (signal.kind === "settled") return { progress, signals, signal };
    if (signal.kind === "stage") {
      progress = {
        ...progress,
        stage: signal.stage,
        waitUntil: signal.waitUntil?.toISOString() ?? null,
      };
    } else {
      vi.setSystemTime(new Date(signal.until.getTime() + 1));
    }
  }
  throw new Error("the send did not settle in 40 turns");
}

const scheduledCount = (f: Fixture) =>
  prisma.scheduledEmail.count({
    where: { emailAccountId: f.box.emailAccountId },
  });

describe.skipIf(!process.env.RUN_DB_TESTS)("Workflow sending", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date());
    h.sends = 0;
    h.writes = 0;
    h.aiAccess = true;
    h.modelCalls = 100;
    h.redis.clear();
    h.mails = new Map([["m1", message()]]);
    h.provider.createDraft = vi.fn(async () => ({ id: "draft1" }));
    h.provider.deleteDraft = vi.fn(async () => {});
    h.provider.getDraftAttachments = vi.fn(async () => ({ attachments: [] }));
    runnerHooks.after = () => undefined;
  });

  afterAll(async () => {
    vi.useRealTimers();
    runnerHooks.after = () => undefined;
    await prisma.user.deleteMany({ where: { id: { in: users } } });
  });

  describe("the letter", () => {
    it("is a reply in the same conversation to the From address, never Reply-To", async () => {
      const f = await setup([reply()]);
      const { ok, letter, id } = (await prepareLetter({
        step: f.step,
        ctx: f.ctx,
        env: f.env,
      })) as Extract<Awaited<ReturnType<typeof prepareLetter>>, { ok: true }>;
      expect(ok).toBe(true);
      expect(letter.recipients).toEqual(["anna@example.com"]);
      expect(letter.email).toMatchObject({
        to: "anna@example.com",
        subject: "Re: Invoice",
        replyToEmail: { threadId: "t1", messageId: "m1" },
      });
      expect(letter.email).not.toHaveProperty("cc");
      expect(letter.email).not.toHaveProperty("bcc");
      expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4/);
    });

    it("keeps an address as written, resolves me, and thread without the person's own addresses", async () => {
      const f = await setup([reply(["carl@example.com", "me", "thread"])]);
      f.env.person.filter.ownAddresses.add("bob@example.com");
      f.env.person.filter.ownAddresses.add("me@example.com");
      const prepared = await prepareLetter({
        step: f.step,
        ctx: f.ctx,
        env: f.env,
      });
      if (!prepared.ok) throw new Error("skipped");
      expect(prepared.letter.recipients).toEqual([
        "carl@example.com",
        f.box.email,
        "anna@example.com",
      ]);
    });

    it("skips no_sender for sender or thread when the run was not started by a mail", async () => {
      const f = await setup([reply()]);
      const none = { ...f.ctx, trigger: null, items: [] };
      const sendStep: WorkflowStep = { ...f.step, do: "send" };
      const result = await prepareLetter({
        step: sendStep,
        ctx: none,
        env: f.env,
      });
      expect(result).toMatchObject({
        ok: false,
        result: { report: { status: "skipped", code: "no_sender" } },
      });
    });

    it("does not read `sender` from a mail that a search found", async () => {
      const f = await setup([reply()]);
      const found: ItemRef = { ...f.ctx.items[0], itemId: "m2" };
      h.mails.set(
        "m2",
        message({ id: "m2" }, { from: "Mallory <mallory@example.com>" }),
      );
      const ctx = {
        ...f.ctx,
        trigger: { ...found, source: "slack", connectionId: "c1" },
        items: [found],
      };
      const result = await prepareLetter({
        step: { ...f.step, do: "send" },
        ctx,
        env: f.env,
      });
      expect(result).toMatchObject({ ok: false });
    });

    it("never answers an out-of-office, bulk or failed-delivery mail", async () => {
      for (const headers of [
        { "auto-submitted": "auto-replied" },
        { precedence: "bulk" },
        { precedence: "list" },
        { "x-autoreply": "yes" },
        { from: "Mail Delivery <mailer-daemon@example.com>" },
      ]) {
        const f = await setup([reply()], { label: `auto${Math.random()}` });
        h.mails.set("m1", message({}, headers));
        const result = await prepareLetter({
          step: f.step,
          ctx: f.ctx,
          env: f.env,
        });
        expect(result).toMatchObject({
          ok: false,
          result: { report: { code: "automatic_mail" } },
        });
        expect(h.writes).toBe(0);
      }
    });

    it("answers a conversation once in 24 hours per workflow", async () => {
      const f = await setup([reply()]);
      const key = `${f.workflowId}:${f.box.emailAccountId}:t1`;
      const row = (createdAt: Date, runKey: string) =>
        prisma.workflowRun.create({
          data: {
            personId: f.person.personId,
            userId: f.box.userId,
            workflowId: f.workflowId,
            runKey,
            nextTryAt: createdAt,
            createdAt,
            state: {
              phase: "done",
              counts: { letters: 1, modelCalls: 1, answered: [key] },
            },
          },
        });
      await row(new Date(Date.now() - 25 * 3600 * SECOND), "old");
      expect(
        await prepareLetter({ step: f.step, ctx: f.ctx, env: f.env }),
      ).toMatchObject({
        ok: true,
      });
      await row(new Date(Date.now() - 3600 * SECOND), "recent");
      expect(
        await prepareLetter({ step: f.step, ctx: f.ctx, env: f.env }),
      ).toMatchObject({
        ok: false,
        result: { report: { code: "answered_already" } },
      });
    });

    it("counts a letter that waits in another run as an answer, but not one that was undone", async () => {
      const f = await setup([reply()]);
      const key = `${f.workflowId}:${f.box.emailAccountId}:t1`;
      const other = (runKey: string, state: object) =>
        prisma.workflowRun.create({
          data: {
            id: `a-${runKey}`,
            personId: f.person.personId,
            userId: f.box.userId,
            workflowId: f.workflowId,
            runKey,
            nextTryAt: new Date(),
            state,
          },
        });
      await other("undone", {
        phase: "done",
        counts: { letters: 0, modelCalls: 1, answered: [] },
      });
      expect(
        await prepareLetter({ step: f.step, ctx: f.ctx, env: f.env }),
      ).toMatchObject({ ok: true });
      await other("waits", {
        phase: "sending",
        ctx: { letters: 0, answered: [] },
        send: { letter: { conversationKey: key } },
      });
      expect(
        await prepareLetter({ step: f.step, ctx: f.ctx, env: f.env }),
      ).toMatchObject({
        ok: false,
        result: { report: { code: "answered_already" } },
      });
    });

    it("gives way to a letter of another run that was saved earlier, whatever the run ids", async () => {
      const f = await setup([reply()]);
      const key = `${f.workflowId}:${f.box.emailAccountId}:t1`;
      const progress = await saved(f);
      const other = (id: string, savedAt: string, stage: string) =>
        prisma.workflowRun.create({
          data: {
            id,
            personId: f.person.personId,
            userId: f.box.userId,
            workflowId: f.workflowId,
            runKey: id,
            nextTryAt: new Date(),
            state: {
              phase: "sending",
              ctx: { letters: 0, answered: [] },
              send: { stage, savedAt, letter: { conversationKey: key } },
            },
          },
        });
      // A later letter of a run with a higher id does not stop this one.
      await other(
        "z-later",
        new Date(Date.now() + 60_000).toISOString(),
        "saved",
      );
      const first = await drive(f, progress);
      expect(first.signal).toMatchObject({
        kind: "settled",
        report: { status: "done" },
      });

      const g = await setup([reply()], { label: "lg" });
      const keyG = `${g.workflowId}:${g.box.emailAccountId}:t1`;
      const progressG = await saved(g);
      await prisma.workflowRun.create({
        data: {
          id: "z-earlier",
          personId: g.person.personId,
          userId: g.box.userId,
          workflowId: g.workflowId,
          runKey: "z-earlier",
          nextTryAt: new Date(),
          state: {
            phase: "sending",
            ctx: { letters: 0, answered: [] },
            send: {
              stage: "saved",
              savedAt: new Date(Date.now() - 60_000).toISOString(),
              letter: { conversationKey: keyG },
            },
          },
        },
      });
      const second = await drive(g, progressG);
      expect(second.signal).toMatchObject({
        kind: "settled",
        report: { status: "skipped", code: "answered_already" },
      });
    });

    it("lets two workflows of two people answer each other once each, then stop", async () => {
      const a = await setup([reply()], { label: "la" });
      const b = await setup([reply()], { label: "lb" });
      const answered = async (f: Fixture, mailFrom: string) => {
        h.engine = f.engine as never;
        h.mails.set("m1", message({}, { from: mailFrom }));
        return prepareLetter({ step: f.step, ctx: f.ctx, env: f.env });
      };
      const firstA = await answered(a, b.box.email);
      const firstB = await answered(b, a.box.email);
      expect(firstA.ok && firstB.ok).toBe(true);
      for (const [f, first] of [
        [a, firstA],
        [b, firstB],
      ] as const) {
        if (!first.ok) throw new Error("skipped");
        await prisma.workflowRun.create({
          data: {
            personId: f.person.personId,
            userId: f.box.userId,
            workflowId: f.workflowId,
            runKey: "first",
            nextTryAt: new Date(),
            state: {
              phase: "done",
              counts: {
                letters: 1,
                modelCalls: 1,
                answered: [first.letter.conversationKey],
              },
            },
          },
        });
      }
      for (const [f, from] of [
        [a, b.box.email],
        [b, a.box.email],
      ] as const) {
        expect(await answered(f, from)).toMatchObject({
          ok: false,
          result: { report: { code: "answered_already" } },
        });
      }
    });

    it("skips choose_mailbox when there is no way to tell which of two mailboxes", async () => {
      const f = await setup([{ ...reply(["a@example.com"]), do: "send" }]);
      f.person.mailboxes.push({
        connectionId: "c9",
        emailAccountId: "other",
        email: "other@example.com",
        provider: "google",
      });
      const result = await prepareLetter({
        step: { ...f.step, do: "send" },
        ctx: { ...f.ctx, trigger: null, items: [] },
        env: f.env,
      });
      expect(result).toMatchObject({
        ok: false,
        result: { report: { code: "choose_mailbox" } },
      });
    });

    it("sends a reply to a mail of another mailbox from the chosen one, with sendFrom", async () => {
      const f = await setup([{ ...reply(), connection_id: "c2" }]);
      f.person.mailboxes.push({
        connectionId: "c2",
        emailAccountId: "chosen-account",
        email: "chosen@example.com",
        provider: "google",
      });
      const prepared = await prepareLetter({
        step: f.step,
        ctx: f.ctx,
        env: f.env,
      });
      if (!prepared.ok) throw new Error("skipped");
      expect(prepared.letter.emailAccountId).toBe(f.box.emailAccountId);
      expect(prepared.letter.email.sendFrom).toMatchObject({
        emailAccountId: "chosen-account",
      });
      expect(prepared.letter.email.replyToEmail?.threadId).toBeUndefined();
    });

    it("refuses a forward from another mailbox: other_mailbox", async () => {
      const f = await setup([
        {
          id: "s1",
          do: "forward",
          instruction: "pass on",
          to: ["carl@example.com"],
          connection_id: "c2",
        },
      ]);
      f.person.mailboxes.push({
        connectionId: "c2",
        emailAccountId: "chosen-account",
        email: "chosen@example.com",
        provider: "google",
      });
      const result = await prepareLetter({
        step: f.step,
        ctx: f.ctx,
        env: f.env,
      });
      expect(result).toMatchObject({
        ok: false,
        result: { report: { code: "other_mailbox" } },
      });
    });

    it("makes a draft for a forward, sends it by draft id with its attachments, and drops it when not sent", async () => {
      h.provider.getDraftAttachments = vi.fn(async () => ({
        attachments: [
          {
            filename: "a.pdf",
            mimeType: "application/pdf",
            size: 1,
            attachmentId: "att1",
          },
        ],
      }));
      const f = await setup([
        {
          id: "s1",
          do: "forward",
          instruction: "pass on",
          to: ["carl@example.com"],
        },
      ]);
      const progress = await saved(f);
      expect(progress.letter.email).toMatchObject({
        providerDraftId: "draft1",
        to: "carl@example.com",
      });
      expect(progress.letter.email.confirmedAttachments?.length).toBe(1);
      expect(h.provider.createDraft).toHaveBeenCalledWith(
        expect.objectContaining({ forwardedMessageId: "m1" }),
      );
      // Recipients now differ from the saved letter: failed, no claim, draft deleted.
      const changed = { ...f.step, to: ["dave@example.com"] };
      const signal = await continueSend({
        step: changed,
        send: progress,
        ctx: f.ctx,
        env: f.env,
        now: new Date(),
      });
      expect(signal).toMatchObject({
        kind: "settled",
        report: { status: "failed", code: "recipients_changed" },
      });
      expect(f.engine.count("claim")).toBe(0);
      expect(h.provider.deleteDraft).toHaveBeenCalledWith("draft1");
      expect(await scheduledCount(f)).toBe(0);
    });

    it("skips no_ai_access and daily_limit for a letter that needs a new text, and ends the run", async () => {
      const f = await setup([reply()]);
      h.aiAccess = false;
      expect(
        await prepareLetter({ step: f.step, ctx: f.ctx, env: f.env }),
      ).toMatchObject({
        ok: false,
        result: { report: { code: "no_ai_access" }, ends: true },
      });
      h.aiAccess = true;
      h.modelCalls = 0;
      expect(
        await prepareLetter({ step: f.step, ctx: f.ctx, env: f.env }),
      ).toMatchObject({
        ok: false,
        result: { report: { code: "daily_limit" }, ends: true },
      });
      expect(h.writes).toBe(0);
    });

    it("needs no model call for a letter whose text an earlier draft step wrote", async () => {
      const f = await setup([reply()]);
      h.modelCalls = 0;
      h.aiAccess = false;
      const ctx = { ...f.ctx, draft: { subject: "S", text: "T" } };
      expect(
        await prepareLetter({ step: f.step, ctx, env: f.env }),
      ).toMatchObject({ ok: true });
    });

    it("skips an address that cannot be one: invalid_recipient", async () => {
      const f = await setup([reply(["not an address"])]);
      expect(
        await prepareLetter({ step: f.step, ctx: f.ctx, env: f.env }),
      ).toMatchObject({
        ok: false,
        result: { report: { code: "invalid_recipient" } },
      });
    });
  });

  describe("sending, never twice", () => {
    it("sends one letter after the undo window and reports done", async () => {
      const f = await setup([reply()]);
      const { signal, progress } = await drive(f, await saved(f));
      expect(signal).toMatchObject({
        kind: "settled",
        report: { status: "done" },
        ends: false,
      });
      expect(h.sends).toBe(1);
      expect(progress.stage).toBe("held");
      const row = await findScheduledEmail(f.box.emailAccountId, progress.id);
      expect(row?.status).toBe("SENT");
    });

    it("holds for the undo window: nothing leaves before the 10 seconds are over", async () => {
      const f = await setup([reply()]);
      const start = Date.now();
      const first = await continueSend({
        step: f.step,
        send: await saved(f),
        ctx: f.ctx,
        env: f.env,
        now: new Date(),
      });
      expect(first.kind).toBe("stage");
      expect(h.sends).toBe(0);
      if (first.kind === "stage") {
        expect(
          (first.waitUntil?.getTime() ?? 0) - start,
        ).toBeGreaterThanOrEqual(10 * SECOND);
      }
    });

    it("sends one letter per step under 20 passes at once", async () => {
      const f = await setup([reply()]);
      const progress = await saved(f);
      const results = await Promise.all(
        Array.from({ length: 20 }, () => drive(f, progress)),
      );
      expect(h.sends).toBe(1);
      expect(await scheduledCount(f)).toBe(1);
      for (const r of results) {
        expect(r.signal).toMatchObject({ kind: "settled" });
      }
      expect(
        results.filter(
          (r) =>
            r.signal.kind === "settled" && r.signal.report?.status === "done",
        ).length,
      ).toBeGreaterThanOrEqual(1);
    });

    it("sends one letter when the process stops after each point and goes on", async () => {
      for (const point of ["claim", "hold", "release"] as const) {
        const f = await setup([reply()], { label: `crash-${point}` });
        const progress = await saved(f);
        let armed = true;
        runnerHooks.after = (p) => {
          if (p === point && armed) {
            armed = false;
            throw new Error(`stopped after ${p}`);
          }
        };
        await expect(drive(f, progress)).rejects.toThrow(
          `stopped after ${point}`,
        );
        // A restart goes on from the saved letter; the clock has moved on a little.
        vi.setSystemTime(new Date(Date.now() + 5 * SECOND));
        const sendsBefore = h.sends;
        const { signal } = await drive(f, progress);
        expect(signal).toMatchObject({
          kind: "settled",
          report: { status: "done" },
        });
        expect(h.sends - sendsBefore).toBeLessThanOrEqual(1);
        expect(await scheduledCount(f)).toBe(1);
      }
    });

    it("does not send twice when the provider accepted the letter and the process stopped", async () => {
      const f = await setup([reply()]);
      const progress = await saved(f);
      const { sendHtmlEmailWithOpenTracking } = await import(
        "@/utils/email/sent-message-open/sent-message-open.server"
      );
      vi.mocked(sendHtmlEmailWithOpenTracking).mockImplementationOnce(
        async () => {
          h.sends += 1;
          throw new Error("stopped after the provider accepted");
        },
      );
      await drive(f, progress).catch(() => undefined);
      vi.setSystemTime(new Date(Date.now() + 5 * 60 * SECOND));
      const second = await drive(f, progress).catch(() => null);
      expect(h.sends).toBe(1);
      if (second?.signal.kind === "settled") {
        expect(["done", "failed"]).toContain(second.signal.report?.status);
      }
    });
  });

  describe("before the claim", () => {
    it("goes on by the waiting letter, not by the recipients, when the stage was not saved", async () => {
      const f = await setup([reply()]);
      const progress = await saved(f);
      const { holdAiSend } = await import("@/utils/mcp/send-confirmation");
      await holdAiSend({
        emailAccountId: f.box.emailAccountId,
        provider: "google",
        mutationId: progress.id,
        threadId: progress.letter.threadId,
        messageIds: progress.letter.messageIds,
        email: progress.letter.email,
        logger,
      });
      // The mail the recipients came from is gone before the run goes on.
      h.mails.set("m1", null);
      const { signal } = await drive(f, progress);
      expect(signal).toMatchObject({ report: { status: "done" } });
      expect(h.sends).toBe(1);
    });

    it("sends nothing when another run of the workflow answered the conversation meanwhile", async () => {
      const f = await setup([reply()]);
      const progress = await saved(f);
      await prisma.workflowRun.create({
        data: {
          personId: f.person.personId,
          userId: f.box.userId,
          workflowId: f.workflowId,
          runKey: "other-run",
          nextTryAt: new Date(),
          state: {
            phase: "done",
            counts: {
              letters: 1,
              modelCalls: 1,
              answered: [progress.letter.conversationKey],
            },
          },
        },
      });
      const { signal } = await drive(f, progress);
      expect(signal).toMatchObject({
        report: { status: "skipped", code: "answered_already" },
        ends: true,
      });
      expect(h.sends).toBe(0);
      expect(f.engine.count("claim")).toBe(0);
    });
  });

  describe("claim answer lost", () => {
    it("repeats the same claim at once and sends one letter", async () => {
      const f = await setup([reply()]);
      f.engine.hooks.loseAnswer.add("claim");
      const { signal } = await drive(f, await saved(f));
      expect(signal).toMatchObject({ report: { status: "done" } });
      expect(h.sends).toBe(1);
      expect(f.engine.count("claim")).toBe(2);
    });

    it("sends when the claim is repeated within the 60 seconds", async () => {
      const f = await setup([reply()]);
      const progress = await saved(f);
      await f.engine.api.claimWorkflowStep(
        f.person.subject as never,
        f.env.engineRunId as never,
        "s1" as never,
        progress.id as never,
      );
      vi.setSystemTime(new Date(Date.now() + 30 * SECOND));
      const { signal } = await drive(f, progress);
      expect(signal).toMatchObject({ report: { status: "done" } });
      expect(h.sends).toBe(1);
    });

    it("does not send when it is repeated after the 60 seconds and no letter exists: send_interrupted", async () => {
      const f = await setup([reply()]);
      const progress = await saved(f);
      await f.engine.api.claimWorkflowStep(
        f.person.subject as never,
        f.env.engineRunId as never,
        "s1" as never,
        progress.id as never,
      );
      vi.setSystemTime(new Date(Date.now() + 61 * SECOND));
      const { signal } = await drive(f, progress);
      expect(signal).toMatchObject({
        report: { status: "failed", code: "send_interrupted" },
        ends: true,
      });
      expect(h.sends).toBe(0);
      // The id is blocked for good: even a later hold of it sends nothing.
      expect(await cancelHeldEmail(f.box.emailAccountId, progress.id)).toBe(
        "cancelled",
      );
    });

    it("goes on by the letter when the claim is uncertain but a letter waits: released once, never held twice", async () => {
      const f = await setup([reply()]);
      const p = await saved(f);
      const { holdAiSend } = await import("@/utils/mcp/send-confirmation");
      await f.engine.api.claimWorkflowStep(
        f.person.subject as never,
        f.env.engineRunId as never,
        "s1" as never,
        p.id as never,
      );
      await holdAiSend({
        emailAccountId: f.box.emailAccountId,
        provider: "google",
        mutationId: p.id,
        threadId: p.letter.threadId,
        messageIds: p.letter.messageIds,
        email: p.letter.email,
        logger,
      });
      vi.setSystemTime(new Date(Date.now() + 61 * SECOND));
      const { signal } = await drive(f, p);
      expect(signal).toMatchObject({ report: { status: "done" } });
      expect(h.sends).toBe(1);
      expect(await scheduledCount(f)).toBe(1);
    });

    it("sends nothing and raises trouble when the engine does not answer, so the waits count", async () => {
      const f = await setup([reply()]);
      f.engine.hooks.down = true;
      const progress = await saved(f);
      await expect(
        continueSend({
          step: f.step,
          send: progress,
          ctx: f.ctx,
          env: f.env,
          now: new Date(),
        }),
      ).rejects.toThrow("did not answer");
      expect(h.sends).toBe(0);
      expect(await scheduledCount(f)).toBe(0);
    });
  });

  describe("claim refused", () => {
    const refuse = async (
      change: (f: Fixture) => void,
    ): Promise<{ f: Fixture; signal: SendSignal }> => {
      const f = await setup([reply()], { label: `r${Math.random()}` });
      const progress = await saved(f);
      change(f);
      const { signal } = await drive(f, progress);
      expect(h.sends).toBe(0);
      expect(await scheduledCount(f)).toBe(0);
      return { f, signal };
    };

    it("sends no letter after the recipients changed, and gives one notice per confirmation", async () => {
      const { f, signal } = await refuse((f) =>
        f.engine.edit(f.person.personId, f.workflowId, {
          steps: [{ ...reply(["other@example.com"]) }],
        }),
      );
      expect(signal).toMatchObject({
        report: { status: "skipped", code: "needs_confirmation" },
        ends: true,
        notice: { kind: "needs_confirmation" },
      });
      // Ten passes see the same key: the notice dedupes on the hash.
      const keys = new Set<string>();
      for (let i = 0; i < 10; i++) {
        const { signal: again } = await drive(
          f,
          await saved(f).catch(() => {
            throw new Error("x");
          }),
        );
        if (again.kind === "settled" && again.notice)
          keys.add(again.notice.key);
      }
      expect(keys.size).toBeLessThanOrEqual(1);
    });

    it("sends no letter after the instruction changed", async () => {
      const { signal } = await refuse((f) =>
        f.engine.edit(f.person.personId, f.workflowId, {
          steps: [{ ...reply(), instruction: "answer rudely" }],
        }),
      );
      expect(signal).toMatchObject({ report: { code: "needs_confirmation" } });
    });

    it("sends no letter after the account changed: mailbox_missing", async () => {
      const { signal } = await refuse((f) => {
        const w = f.engine.workflow(f.person.personId, f.workflowId);
        if (w) w.missing_mailboxes = [{ connection_id: "c1", source: "gmail" }];
      });
      expect(signal).toMatchObject({
        report: { code: "mailbox_missing" },
        notice: { kind: "mailbox_missing", key: "c1" },
      });
    });

    it("sends no letter when switched off, and gives no notice", async () => {
      const { signal } = await refuse((f) => {
        const w = f.engine.workflow(f.person.personId, f.workflowId);
        if (w) w.state = "off";
      });
      expect(signal).toMatchObject({ report: { code: "switched_off" } });
      expect(signal.kind === "settled" && signal.notice).toBeFalsy();
    });

    it("sends no letter when the workflow is deleted", async () => {
      const { signal } = await refuse((f) =>
        f.engine.remove(f.person.personId, f.workflowId),
      );
      expect(signal).toMatchObject({
        kind: "settled",
        deleted: true,
        ends: true,
      });
    });

    it("sends no letter for a run by hand that is unconfirmed", async () => {
      const f = await setup([reply()], { label: "hand" });
      const w = f.engine.workflow(f.person.personId, f.workflowId);
      if (w) {
        w.confirmed = false;
        w.state = "needs_confirmation";
      }
      f.env.byHand = true;
      const { signal } = await drive(f, await saved(f));
      expect(signal).toMatchObject({ report: { code: "needs_confirmation" } });
      expect(h.sends).toBe(0);
    });
  });

  describe("during the 10 seconds", () => {
    const toHeld = async (f: Fixture) => {
      const progress = await saved(f);
      const signal = await continueSend({
        step: f.step,
        send: progress,
        ctx: f.ctx,
        env: f.env,
        now: new Date(),
      });
      if (signal.kind !== "stage") throw new Error("not held");
      return {
        ...progress,
        stage: "held" as const,
        waitUntil: signal.waitUntil?.toISOString() ?? null,
      };
    };

    it("takes the letter back when the workflow is switched off", async () => {
      const f = await setup([reply()]);
      const held = await toHeld(f);
      const w = f.engine.workflow(f.person.personId, f.workflowId);
      if (w) w.state = "off";
      const { signal } = await drive(f, held);
      expect(signal).toMatchObject({ report: { code: "switched_off" } });
      expect(h.sends).toBe(0);
      expect(
        (await findScheduledEmail(f.box.emailAccountId, held.id))?.status,
      ).toBe("CANCELLED");
    });

    it("takes the letter back when the workflow is deleted", async () => {
      const f = await setup([reply()]);
      const held = await toHeld(f);
      f.engine.remove(f.person.personId, f.workflowId);
      const { signal } = await drive(f, held);
      expect(signal).toMatchObject({ deleted: true });
      expect(h.sends).toBe(0);
    });

    it("lets the general cron send it first: then the letter decides and says done", async () => {
      const f = await setup([reply()]);
      const held = await toHeld(f);
      const { processDueScheduledEmails } = await import(
        "@/utils/scheduled-email/service"
      );
      await prisma.scheduledEmail.deleteMany({
        where: {
          emailAccountId: { not: f.box.emailAccountId },
          emailAccount: { userId: { in: users } },
        },
      });
      vi.setSystemTime(new Date(Date.now() + 11 * SECOND));
      await processDueScheduledEmails(logger, new Date());
      expect(h.sends).toBe(1);
      // Switched off only after it left: too late to take back, the letter wins.
      const w = f.engine.workflow(f.person.personId, f.workflowId);
      if (w) w.state = "off";
      const { signal } = await drive(f, held);
      expect(signal).toMatchObject({ report: { status: "done" } });
      expect(h.sends).toBe(1);
    });

    it("answers undone when the person undoes it", async () => {
      const f = await setup([reply()]);
      const held = await toHeld(f);
      expect(await cancelHeldEmail(f.box.emailAccountId, held.id)).toBe(
        "cancelled",
      );
      const { signal } = await drive(f, held);
      expect(signal).toMatchObject({
        report: { status: "skipped", code: "undone" },
        ends: true,
      });
      expect(h.sends).toBe(0);
    });

    it("takes the letter back and fails sign_in_needed when the sign-in is lost", async () => {
      const f = await setup([reply()]);
      const held = await toHeld(f);
      const { sendHtmlEmailWithOpenTracking } = await import(
        "@/utils/email/sent-message-open/sent-message-open.server"
      );
      vi.mocked(sendHtmlEmailWithOpenTracking).mockRejectedValueOnce(
        new Error("invalid_grant"),
      );
      const { signal } = await drive(f, held);
      expect(signal).toMatchObject({
        report: { status: "failed", code: "sign_in_needed" },
        notice: { kind: "sign_in_needed", key: f.env.engineRunId },
      });
      expect(h.sends).toBe(0);
      expect(
        (await findScheduledEmail(f.box.emailAccountId, held.id))?.status,
      ).toBe("CANCELLED");
    });

    it("fails check_sent with a notice when it is not known whether it left", async () => {
      const f = await setup([reply()]);
      const held = await toHeld(f);
      await prisma.scheduledEmail.updateMany({
        where: {
          emailAccountId: f.box.emailAccountId,
          clientMutationId: held.id,
        },
        data: { status: "UNCERTAIN" },
      });
      const { signal } = await drive(f, held);
      expect(signal).toMatchObject({
        report: { status: "failed", code: "check_sent" },
        notice: { kind: "check_sent" },
      });
      expect(h.sends).toBe(0);
    });

    it("fails not_sent when the letter failed", async () => {
      const f = await setup([reply()]);
      const held = await toHeld(f);
      await prisma.scheduledEmail.updateMany({
        where: {
          emailAccountId: f.box.emailAccountId,
          clientMutationId: held.id,
        },
        data: { status: "FAILED", error: "boom" },
      });
      const { signal } = await drive(f, held);
      expect(signal).toMatchObject({
        report: { status: "failed", code: "not_sent" },
      });
    });

    it("ends with mailbox_missing when the mailbox is unlinked", async () => {
      const f = await setup([reply()]);
      const held = await toHeld(f);
      await prisma.emailAccount.delete({ where: { id: f.box.emailAccountId } });
      const { signal } = await drive(f, held);
      expect(signal).toMatchObject({
        report: { code: "mailbox_missing" },
        ends: true,
      });
      expect(h.sends).toBe(0);
    });

    it("sends nothing and leaves no row when the user is deleted", async () => {
      const f = await setup([reply()]);
      const held = await toHeld(f);
      await prisma.user.delete({ where: { id: f.box.userId } });
      expect(
        await findScheduledEmail(f.box.emailAccountId, held.id),
      ).toBeNull();
      const { signal } = await drive(f, held);
      expect(signal).toMatchObject({ report: { code: "mailbox_missing" } });
      expect(h.sends).toBe(0);
    });
  });
});
