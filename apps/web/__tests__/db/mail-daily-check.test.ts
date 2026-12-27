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
vi.mock("@/utils/email/watch-manager", () => ({ unwatchEmails: vi.fn() }));
vi.mock("@/utils/ai/choose-rule/run-rules", () => ({
  runRules: vi.fn().mockResolvedValue([]),
}));
vi.mock("@/utils/mailbox-push", () => ({ notifyMailboxChanged: vi.fn() }));
vi.mock("@/utils/posthog", () => ({ trackError: vi.fn() }));
vi.mock("@/utils/email/rate-limit", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/utils/email/rate-limit")>()),
  getEmailProviderRateLimitState: vi.fn().mockResolvedValue(null),
}));

import {
  createMockEmailProvider,
  getMockParsedMessage,
} from "@/__tests__/mocks/email-provider.mock";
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
import { runRules } from "@/utils/ai/choose-rule/run-rules";
import { runMailDailyCheck } from "@/utils/mail-daily-check/run";
import { runMailWork } from "@/utils/mail-work/run";
import { requestMailCheck } from "@/utils/mail-work/request";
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
          if (known.has(id)) {
            return getMockParsedMessage({
              id,
              threadId: `thread-${id}`,
              internalDate: String(Date.now() - 2 * HOUR),
            });
          }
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

  it("makes mailboxes the time did not reach not checked", async () => {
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
      uncertain: 0,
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

  it("does not count or save mail that came before the marks started", async () => {
    const saved = await migrationDates();
    await setMigrationDates({
      old: new Date(Date.now() - 10 * DAY),
      next: new Date(Date.now() - 4 * HOUR),
    });
    try {
      inbox.push({ id: "m-old", receivedAt: new Date(Date.now() - 5 * HOUR) });
      const result = await run();
      expect(result.mailboxes["daily-a"].arrived).toBe(0);
      expect(result.mailboxes["daily-a"].missed).toBe(0);
      expect(
        await prisma.mailWork.count({ where: { emailAccountId: "daily-a" } }),
      ).toBe(0);
    } finally {
      await setMigrationDates(saved);
    }
  });

  it("runs no rule on moved-in mail when a mail check is due", async () => {
    state.redis.set("message-moved-in:daily-a@example.invalid:m-moved", "1");
    inbox.push({
      id: "m-moved",
      receivedAt: new Date(Date.now() - 2 * HOUR),
    });
    known.add("m-moved");
    await requestMailCheck({
      emailAccountId: "daily-a",
      from: new Date(Date.now() - 24 * HOUR),
    });

    await runMailWork(createRunClock(new Date(), undefined, 200_000));

    expect(runRules).not.toHaveBeenCalled();
    expect(
      await prisma.mailWork.count({
        where: { emailAccountId: "daily-a", messageId: "m-moved" },
      }),
    ).toBe(0);
  });

  it("saves nothing and reports it when the migration has not finished", async () => {
    await setMigrationFinishedAt(null);
    try {
      inbox.push({ id: "m-1", receivedAt: new Date(Date.now() - 3 * HOUR) });
      const result = await run();
      expect(result.mailboxes["daily-a"].notChecked).toBe(
        "MigrationNotFinished",
      );
      expect(
        await prisma.mailWork.count({
          where: { emailAccountId: { in: boxes } },
        }),
      ).toBe(0);
    } finally {
      await setMigrationFinishedAt(new Date(Date.now() - 10 * DAY));
    }
  });

  it("counts a mailbox with 35,000 sending actions in bounded queries", async () => {
    const at = new Date(Date.now() - 3 * HOUR);
    const total = 35_000;
    const ids = Array.from({ length: total }, (_, i) => `bulk-${i}`);
    await prisma.executedRule.createMany({
      data: ids.map((id) => ({
        id,
        messageId: id,
        threadId: "t",
        status: ExecutedRuleStatus.APPLIED,
        automated: true,
        emailAccountId: "daily-a",
      })),
    });
    await prisma.executedAction.createMany({
      data: [...ids, "bulk-0"].map((id, i) => ({
        type: ActionType.REPLY,
        to: "someone@example.invalid",
        executedRuleId: id,
        executedAt: at,
        sentMessageIds: [`sent-${i}`],
      })),
    });
    for (let i = 0; i <= total; i++) known.add(`sent-${i}`);

    const result = await run();

    expect(result.mailboxes["daily-a"]).toMatchObject({
      sentTwice: 1,
      sentNotFound: 0,
      notChecked: null,
    });
  });

  it.each([
    "sends",
    "twice",
    "letters",
  ] as const)("makes one mailbox not checked when its %s part throws", async (part) => {
    await seedWork("daily-a");
    await seedWork("daily-b");
    const fail = (
      model: "emailSendOperation" | "executedAction" | "scheduledEmail",
    ) => {
      const original = prisma[model].findMany.bind(prisma[model]) as (
        args: any,
      ) => unknown;
      return vi.spyOn(prisma[model], "findMany" as never).mockImplementation(((
        args: any,
      ) => {
        const own =
          args?.where?.emailAccountId === "daily-a" ||
          args?.where?.executedRule?.emailAccountId === "daily-a";
        const hit =
          (part === "sends" &&
            model === "emailSendOperation" &&
            args.where.status === EmailSendOperationStatus.SENT) ||
          (part === "twice" &&
            model === "executedAction" &&
            args.select?.executedRuleId &&
            args.select?.id) ||
          (part === "letters" && model === "scheduledEmail");
        if (own && hit) return Promise.reject(new Error("forced"));
        return original(args);
      }) as never);
    };
    const spies = [
      fail("emailSendOperation"),
      fail("executedAction"),
      fail("scheduledEmail"),
    ];
    let result: Awaited<ReturnType<typeof run>>;
    try {
      result = await run();
    } finally {
      for (const spy of spies) spy.mockRestore();
    }

    const a = result.mailboxes["daily-a"];
    expect(a.notChecked).toBe("Error");
    expect(a.arrived).toBe(8);
    expect(a.sent).toBe(part === "sends" ? 0 : 3);
    expect(a.sentTwice).toBe(part === "twice" ? 0 : 1);
    expect(a.uncertain).toBe(part === "letters" ? 0 : 1);
    expect(result.mailboxes["daily-b"]).toMatchObject({
      arrived: 8,
      sent: 3,
      sentTwice: 1,
      uncertain: 1,
      notChecked: null,
    });
    expect(captureException).toHaveBeenCalledTimes(1);
  });

  it("ends on time when a database count never answers", async () => {
    await seedWork("daily-a");
    await seedWork("daily-b");
    const original = prisma.emailSendOperation.findMany.bind(
      prisma.emailSendOperation,
    ) as (args: any) => unknown;
    const spy = vi
      .spyOn(prisma.emailSendOperation, "findMany" as never)
      .mockImplementation(((args: any) =>
        args?.where?.emailAccountId === "daily-a" &&
        args.where.status === EmailSendOperationStatus.SENT
          ? new Promise(() => {})
          : original(args)) as never);
    const start = Date.now();
    let result: Awaited<ReturnType<typeof run>>;
    try {
      const now = new Date();
      result = await runMailDailyCheck({
        now,
        clock: createRunClock(now),
        waitMs: 3000,
      });
    } finally {
      spy.mockRestore();
    }

    expect(Date.now() - start).toBeLessThan(8000);
    expect(result.mailboxes["daily-a"]).toMatchObject({
      arrived: 8,
      notChecked: "OutOfTime",
    });
    expect(result.mailboxes["daily-b"]).toMatchObject({
      arrived: 8,
      sent: 3,
      sentTwice: 1,
      notChecked: null,
    });
  });

  it("logs a clean day without raising anything", async () => {
    await run();
    expect(captureException).not.toHaveBeenCalled();
  });
});

async function seedWork(id: string) {
  const at = new Date(Date.now() - 3 * HOUR);
  inbox.push({ id: `arrived-${id}`, receivedAt: at });
  await prisma.emailSendOperation.create({
    data: {
      emailAccountId: id,
      clientMutationId: `${id}-op`,
      payloadHash: "hash",
      status: EmailSendOperationStatus.SENT,
      processingStartedAt: at,
      result: { messageId: `${id}-op-sent`, threadId: "t" },
    },
  });
  await prisma.emailSendOperation.create({
    data: {
      emailAccountId: id,
      clientMutationId: `${id}-uncertain`,
      payloadHash: "hash",
      status: EmailSendOperationStatus.UNCERTAIN,
      processingStartedAt: at,
    },
  });
  const executed = await prisma.executedRule.create({
    data: {
      messageId: `${id}-m`,
      threadId: "t",
      status: ExecutedRuleStatus.APPLIED,
      automated: true,
      emailAccountId: id,
    },
  });
  for (const sentId of [`${id}-s1`, `${id}-s2`]) {
    await prisma.executedAction.create({
      data: {
        type: ActionType.REPLY,
        to: "someone@example.invalid",
        executedRuleId: executed.id,
        executedAt: at,
        sentMessageIds: [sentId],
      },
    });
  }
  for (const sentId of [`${id}-op-sent`, `${id}-s1`, `${id}-s2`]) {
    known.add(sentId);
    sent.push({ id: sentId, receivedAt: at });
  }
}

const MIGRATIONS = {
  old: "20261225200000_mail_work",
  next: "20261227120000_mail_daily_check",
};

async function migrationDates() {
  const rows = await prisma.$queryRaw<
    { migration_name: string; finished_at: Date | null }[]
  >`SELECT migration_name, finished_at FROM _prisma_migrations
    WHERE migration_name IN (${MIGRATIONS.old}, ${MIGRATIONS.next})`;
  const at = (name: string) =>
    rows.find((row) => row.migration_name === name)?.finished_at ?? null;
  return { old: at(MIGRATIONS.old), next: at(MIGRATIONS.next) };
}

async function setMigrationDates(dates: {
  old: Date | null;
  next: Date | null;
}) {
  for (const key of ["old", "next"] as const) {
    await prisma.$executeRaw`
      UPDATE _prisma_migrations SET finished_at = ${dates[key]}
      WHERE migration_name = ${MIGRATIONS[key]}`;
  }
}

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
  await prisma.user.create({
    data: { id, email: `owner-${id}@example.invalid` },
  });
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
