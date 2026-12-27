import { NextRequest } from "next/server";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

const state = vi.hoisted(() => ({
  redis: new Map<string, unknown>(),
  redisDown: false,
}));

vi.mock("@/env", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/env")>();
  const settings: Record<string, unknown> = {
    NEXT_PUBLIC_BYPASS_PREMIUM_CHECKS: true,
    CRON_SECRET: "made-up-secret",
  };
  const env = new Proxy(original.env, {
    get: (target, key) =>
      String(key) in settings
        ? settings[String(key)]
        : Reflect.get(target, key),
  });
  return { ...original, env };
});
vi.mock("@/utils/redis", () => ({
  redis: {
    set: vi.fn(async (key: string, value: unknown) => {
      state.redis.set(key, value);
      return "OK";
    }),
    get: vi.fn(async (key: string) => {
      if (state.redisDown) throw new Error("Redis unavailable");
      return state.redis.get(key) ?? null;
    }),
    exists: vi.fn(async () => 0),
    del: vi.fn(async () => 0),
  },
}));
vi.mock("@/utils/middleware", async () => {
  const { createWithErrorTestMiddleware } = await import("@/__tests__/helpers");
  return createWithErrorTestMiddleware();
});
vi.mock("@/utils/error", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/utils/error")>()),
  captureException: vi.fn(),
}));
vi.mock("@/utils/email/provider", () => ({ createEmailProvider: vi.fn() }));
vi.mock("@/utils/email/rate-limit", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/utils/email/rate-limit")>()),
  getEmailProviderRateLimitState: vi.fn().mockResolvedValue(null),
}));

import { createMockEmailProvider } from "@/__tests__/mocks/email-provider.mock";
import { GET } from "@/app/api/cron/mail-daily-check/route";
import {
  ActionType,
  EmailSendOperationStatus,
  ExecutedActionStatus,
  ExecutedRuleStatus,
  ScheduledActionStatus,
  ScheduledEmailStatus,
} from "@/generated/prisma/enums";
import { createEmailProvider } from "@/utils/email/provider";
import { createRunClock } from "@/utils/engine/run-clock";
import { captureException } from "@/utils/error";
import { runMailDailyCheck } from "@/utils/mail-daily-check/run";
import { MIGRATION_NAME } from "@/utils/mail-daily-check/window";
import prisma from "@/utils/prisma";

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const boxes = ["daily-a", "daily-b", "daily-c"];

let inbox: { id: string; receivedAt: Date }[];
let sent: { id: string; receivedAt: Date }[];
let known: Set<string>;
let savedFinishedAt: Date | null = null;

vi.setConfig({ testTimeout: 60_000 });

describe.skipIf(!process.env.RUN_DB_TESTS)("Daily mail check", () => {
  beforeAll(async () => {
    const [row] = await prisma.$queryRaw<{ finished_at: Date | null }[]>`
      SELECT finished_at FROM _prisma_migrations
      WHERE migration_name = ${MIGRATION_NAME}`;
    savedFinishedAt = row?.finished_at ?? null;
    await setMigrationFinishedAt(new Date(Date.now() - 10 * DAY));
  });

  afterAll(async () => {
    await setMigrationFinishedAt(savedFinishedAt);
    await cleanup();
  });

  beforeEach(async () => {
    vi.clearAllMocks();
    state.redis.clear();
    state.redisDown = false;
    inbox = [];
    sent = [];
    known = new Set();
    await cleanup();
    for (const id of boxes) await seedMailbox(id);
    vi.mocked(createEmailProvider).mockImplementation(async () =>
      createMockEmailProvider({
        getMessageIdsInFolder: vi.fn(async ({ folder, after }) => ({
          messages: (folder === "inbox" ? inbox : sent)
            .filter((message) => message.receivedAt >= after)
            .map(({ id }) => ({ id, threadId: `thread-${id}` })),
        })),
        getMessage: vi.fn(async (id: string) => {
          if (known.has(id)) return { id } as never;
          throw new Error("Requested entity was not found.");
        }),
        getMessagesBatch: vi.fn(async () => []),
      }),
    );
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("refuses a request without the secret", async () => {
    const response = await GET(
      new NextRequest("http://localhost/api/cron/mail-daily-check"),
      {} as never,
    );
    expect(response.status).toBe(401);
  });

  it("counts each message once, and saves only the missed ones", async () => {
    const old = new Date(Date.now() - 3 * HOUR);
    for (const id of [
      "m-handled",
      "m-done",
      "m-waiting",
      "m-given-up",
      "m-moved",
      "m-missed",
    ]) {
      inbox.push({ id, receivedAt: old });
    }
    inbox.push({
      id: "m-recent",
      receivedAt: new Date(Date.now() - 10 * MINUTE),
    });
    await prisma.executedRule.create({
      data: {
        messageId: "m-handled",
        threadId: "t",
        status: ExecutedRuleStatus.APPLIED,
        automated: true,
        emailAccountId: "daily-a",
      },
    });
    state.redis.set("message-done:daily-a@example.invalid:m-done", "1");
    state.redis.set("message-moved-in:daily-a@example.invalid:m-moved", "1");
    await prisma.mailWork.create({
      data: {
        emailAccountId: "daily-a",
        messageId: "m-waiting",
        nextTryAt: old,
      },
    });
    await prisma.mailWork.create({
      data: {
        emailAccountId: "daily-a",
        messageId: "m-given-up",
        nextTryAt: old,
        givenUpAt: old,
      },
    });

    const result = await run();

    expect(result.mailboxes["daily-a"]).toMatchObject({
      arrived: 6,
      handled: 2,
      waiting: 1,
      movedIn: 1,
      missed: 2,
      notChecked: null,
    });
    const rows = await prisma.mailWork.findMany({
      where: { emailAccountId: "daily-a", givenUpAt: null },
      select: { messageId: true },
    });
    expect(rows.map((row) => row.messageId).sort()).toEqual([
      "m-missed",
      "m-waiting",
    ]);
  });

  it("counts mail that is 10 minutes old on the next day", async () => {
    inbox.push({
      id: "m-late",
      receivedAt: new Date(Date.now() - 10 * MINUTE),
    });
    expect((await run()).mailboxes["daily-a"].arrived).toBe(0);

    const tomorrow = new Date(Date.now() + DAY);
    const result = await runMailDailyCheck({
      now: tomorrow,
      clock: createRunClock(tomorrow),
    });
    expect(result.mailboxes["daily-a"].arrived).toBe(1);
  });

  it("makes a mailbox not checked, and saves nothing, when Redis is down", async () => {
    inbox.push({ id: "m-1", receivedAt: new Date(Date.now() - 3 * HOUR) });
    state.redisDown = true;

    const result = await run();

    expect(result.mailboxes["daily-a"]).toMatchObject({
      missed: 0,
      notChecked: "Error",
    });
    expect(
      await prisma.mailWork.count({ where: { emailAccountId: "daily-a" } }),
    ).toBe(0);
  });

  it("leaves out a mailbox with nothing switched on, and a disconnected one", async () => {
    await prisma.rule.deleteMany({ where: { emailAccountId: "daily-a" } });
    await prisma.account.updateMany({
      where: { userId: "daily-b" },
      data: { disconnectedAt: new Date(Date.now() - 7 * DAY) },
    });
    await prisma.account.updateMany({
      where: { userId: "daily-c" },
      data: { disconnectedAt: new Date(Date.now() - HOUR) },
    });

    const result = await run();

    expect(result.total.leftOut.nothingOn).toBeGreaterThanOrEqual(1);
    expect(result.total.leftOut.disconnectedEarlier).toBeGreaterThanOrEqual(1);
    expect(result.mailboxes["daily-c"].notChecked).toBe("Disconnected");
    expect(result.mailboxes["daily-a"]?.notChecked ?? null).toBeNull();
  });

  it("reports the database counts of mailboxes the time did not reach", async () => {
    await prisma.emailSendOperation.create({
      data: {
        emailAccountId: "daily-a",
        clientMutationId: "op-1",
        payloadHash: "hash",
        status: EmailSendOperationStatus.UNCERTAIN,
        processingStartedAt: new Date(Date.now() - 3 * HOUR),
      },
    });
    const start = new Date();
    const result = await runMailDailyCheck({
      now: start,
      clock: createRunClock(start, () => 10 * MINUTE),
    });

    expect(result.mailboxes["daily-a"]).toMatchObject({
      uncertain: 1,
      notChecked: "OutOfTime",
    });
    expect(captureException).toHaveBeenCalledTimes(1);
  });

  it("finds a send that is gone, and one that is there", async () => {
    const at = new Date(Date.now() - 3 * HOUR);
    for (const messageId of ["sent-gone", "sent-there"]) {
      await prisma.emailSendOperation.create({
        data: {
          emailAccountId: "daily-a",
          clientMutationId: messageId,
          payloadHash: "hash",
          status: EmailSendOperationStatus.SENT,
          processingStartedAt: at,
          result: { messageId, threadId: "t" },
        },
      });
    }
    await prisma.emailSendOperation.create({
      data: {
        emailAccountId: "daily-a",
        clientMutationId: "no-id",
        payloadHash: "hash",
        status: EmailSendOperationStatus.SENT,
        processingStartedAt: at,
        result: {},
      },
    });
    known.add("sent-there");

    const result = await run();

    expect(result.mailboxes["daily-a"]).toMatchObject({
      sent: 2,
      sentNotFound: 1,
      withoutId: 1,
      notChecked: null,
    });
  });

  it("counts a rule that ran twice, and not two rules", async () => {
    const at = new Date(Date.now() - 3 * HOUR);
    const ruleA = await prisma.rule.create({
      data: { name: "A", instructions: "A", emailAccountId: "daily-a" },
    });
    const ruleB = await prisma.rule.create({
      data: { name: "B", instructions: "B", emailAccountId: "daily-a" },
    });
    const send = async (ruleId: string, id: string, executedAt: Date) => {
      const executed = await prisma.executedRule.create({
        data: {
          messageId: "m-1",
          threadId: "t",
          status: ExecutedRuleStatus.APPLIED,
          automated: true,
          emailAccountId: "daily-a",
          ruleId,
        },
      });
      await prisma.executedAction.create({
        data: {
          type: ActionType.REPLY,
          to: "someone@example.invalid",
          executedRuleId: executed.id,
          executedAt,
          sentMessageIds: [id],
        },
      });
      known.add(id);
    };
    await send(ruleA.id, "s-1", new Date(at.getTime() - 40 * DAY));
    await send(ruleA.id, "s-2", at);
    await send(ruleB.id, "s-3", at);

    const result = await run();

    expect(result.mailboxes["daily-a"].sentTwice).toBe(1);
  });

  it("counts letters that did not leave once, in the first that fits", async () => {
    const old = new Date(Date.now() - 2 * HOUR);
    await prisma.scheduledEmail.create({
      data: {
        emailAccountId: "daily-a",
        clientMutationId: "letter-1",
        payloadHash: "hash",
        payload: {},
        sendAt: old,
        status: ScheduledEmailStatus.PENDING,
      },
    });
    await prisma.emailSendOperation.create({
      data: {
        emailAccountId: "daily-a",
        clientMutationId: "letter-1",
        payloadHash: "hash",
        status: EmailSendOperationStatus.UNCERTAIN,
        processingStartedAt: old,
      },
    });
    const executed = await prisma.executedRule.create({
      data: {
        messageId: "m-2",
        threadId: "t",
        status: ExecutedRuleStatus.APPLIED,
        automated: true,
        emailAccountId: "daily-a",
      },
    });
    await prisma.scheduledAction.create({
      data: {
        executedRuleId: executed.id,
        actionType: ActionType.ARCHIVE,
        messageId: "m-2",
        threadId: "t",
        scheduledFor: old,
        emailAccountId: "daily-a",
        status: ScheduledActionStatus.FAILED,
      },
    });
    await prisma.executedAction.create({
      data: {
        type: ActionType.SEND_EMAIL,
        executedRuleId: executed.id,
        executionStatus: ExecutedActionStatus.FAILED,
        executedAt: old,
      },
    });

    const result = await run();

    expect(result.mailboxes["daily-a"]).toMatchObject({
      uncertain: 1,
      overdue: 0,
      failed: 1,
    });
  });

  it("logs a clean day without raising anything", async () => {
    await run();
    expect(captureException).not.toHaveBeenCalled();
  });
});

function run() {
  const now = new Date();
  return runMailDailyCheck({ now, clock: createRunClock(now) });
}

async function setMigrationFinishedAt(date: Date | null) {
  await prisma.$executeRaw`
    UPDATE _prisma_migrations SET finished_at = ${date}
    WHERE migration_name = ${MIGRATION_NAME}`;
}

async function seedMailbox(id: string) {
  const email = `${id}@example.invalid`;
  // The sign-in address differs from the mailbox address, as for a second mailbox.
  await prisma.user.create({ data: { id, email: `owner-${id}@example.invalid` } });
  const account = await prisma.account.create({
    data: {
      userId: id,
      provider: "google",
      providerAccountId: id,
      access_token: "made-up",
      refresh_token: "made-up",
      expires_at: new Date(Date.now() + DAY),
    },
  });
  await prisma.emailAccount.create({
    data: {
      id,
      email,
      userId: id,
      accountId: account.id,
      createdAt: new Date(Date.now() - 30 * DAY),
    },
  });
  await prisma.rule.create({
    data: {
      name: "Made up",
      instructions: "Made up",
      emailAccountId: id,
      createdAt: new Date(Date.now() - 20 * DAY),
    },
  });
}

async function cleanup() {
  await prisma.user.deleteMany({ where: { id: { in: boxes } } });
}
