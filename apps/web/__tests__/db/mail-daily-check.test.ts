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
  onGet: null as null | ((key: string) => void),
  bypassPremium: true,
}));

vi.mock("@/env", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/env")>();
  const settings: Record<string, unknown> = {
    CRON_SECRET: "made-up-secret",
  };
  const env = new Proxy(original.env, {
    get: (target, key) =>
      String(key) === "NEXT_PUBLIC_BYPASS_PREMIUM_CHECKS"
        ? state.bypassPremium
        : String(key) in settings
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
      state.onGet?.(key);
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
// Forced failures only: every other test sends through the real code.
vi.mock("@/utils/email/durable-email-send", async (importOriginal) => {
  const original =
    await importOriginal<typeof import("@/utils/email/durable-email-send")>();
  return {
    ...original,
    executeDurableEmailSend: vi.fn(original.executeDurableEmailSend),
  };
});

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
import { ProviderRateLimitModeError } from "@/utils/email/rate-limit-mode-error";
import { redis } from "@/utils/redis";
import { createRunClock } from "@/utils/engine/run-clock";
import { captureException } from "@/utils/error";
import { runRules } from "@/utils/ai/choose-rule/run-rules";
import { runMailDailyCheck } from "@/utils/mail-daily-check/run";
import { executeDurableEmailSend } from "@/utils/email/durable-email-send";
import { processDueScheduledEmails } from "@/utils/scheduled-email/service";
import { createTestLogger } from "@/__tests__/helpers";
import { processHistoryItem as processGmailHistoryItem } from "@/utils/webhook/google/process-history-item";
import { HistoryEventType } from "@/utils/webhook/google/types";
import { processHistoryForUser as processOutlookHistory } from "@/utils/webhook/outlook/process-history";
import { runMailWork } from "@/utils/mail-work/run";
import { requestMailCheck } from "@/utils/mail-work/request";
import { MIGRATION_NAME } from "@/utils/mail-daily-check/window";
import prisma from "@/utils/prisma";

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const boxes = ["daily-a", "daily-b", "daily-c"];
const SCHEDULED_ID = "0b6f4c1e-2d3a-4f5b-8c7d-9e0f1a2b3c4d";

let inbox: { id: string; receivedAt: Date }[];
let sent: { id: string; receivedAt: Date }[];
let known: Set<string>;
let savedFinishedAt: Date | null = null;

type Behaviour = {
  listIds?: (args: {
    folder: string;
    maxResults?: number;
  }) => Promise<{ messages: { id: string; threadId: string }[] }>;
  getMessage?: (id: string) => Promise<unknown>;
  getMessagesBatch?: (ids: string[]) => Promise<unknown[]>;
  createError?: unknown;
};
const behaviours = new Map<string, Behaviour>();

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
    state.onGet = null;
    inbox = [];
    sent = [];
    known = new Set();
    await cleanup();
    for (const id of boxes) await seedMailbox(id);
    state.bypassPremium = true;
    behaviours.clear();
    vi.mocked(createEmailProvider).mockImplementation(
      async ({ emailAccountId, provider }) => {
        const stored = state.redis.get(
          `email-provider-rate-limit:${emailAccountId}`,
        );
        if (typeof stored === "string") {
          const limit = JSON.parse(stored);
          if (new Date(limit.retryAt) > new Date()) {
            throw new ProviderRateLimitModeError({
              provider: limit.provider,
              retryAt: new Date(limit.retryAt),
            });
          }
        }
        const own = behaviours.get(emailAccountId) ?? {};
        if (own.createError) throw own.createError;
        return createMockEmailProvider({
          name: provider,
          getMessageIdsInFolder: vi.fn(async (args) => {
            if (own.listIds) return own.listIds(args);
            return {
              messages: (args.folder === "inbox" ? inbox : sent)
                .filter((message) => message.receivedAt >= args.after)
                .map(({ id }) => ({ id, threadId: `thread-${id}` })),
            };
          }),
          getMessage: vi.fn(async (id: string) => {
            if (own.getMessage) return own.getMessage(id);
            if (known.has(id)) {
              return getMockParsedMessage({
                id,
                threadId: `thread-${id}`,
                internalDate: String(Date.now() - 2 * HOUR),
              });
            }
            throw new Error("Requested entity was not found.");
          }),
          getMessagesBatch: vi.fn(async (ids: string[]) =>
            own.getMessagesBatch ? own.getMessagesBatch(ids) : [],
          ),
        });
      },
    );
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.mocked(executeDurableEmailSend).mockReset();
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

    // `sent` counts the sends with an id; `withoutId` those without.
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

    const longest = watchLongestArray();
    let result: Awaited<ReturnType<typeof run>>;
    try {
      result = await run();
    } finally {
      longest.stop();
    }
    expect(longest.value()).toBeGreaterThan(0);
    // The value of LOOKUP_CHUNK as a number: no read holds a longer list.
    expect(longest.value()).toBeLessThanOrEqual(1000);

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
      return vi.spyOn(prisma[model] as any, "findMany").mockImplementation(((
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
      .spyOn(prisma.emailSendOperation as any, "findMany")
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

  describe("rate limits and unfinished counts", () => {
    it.each([
      ["google", "google"],
      ["microsoft", "google"],
      ["google", "microsoft"],
    ] as const)("limits only the mailbox that answered 429 (home %s, other %s)", async (homeProvider, otherProvider) => {
      await seedPerson({
        "p-a": homeProvider,
        "p-b": otherProvider,
        "p-c": "google",
      });
      await seedSend("p-a", "sa-1");
      await seedSend("p-a", "sa-2");
      const batchOfC = vi.fn(async () => []);
      behaviours.set("p-b", {
        getMessage: async (id) => {
          if (id === "sa-1") return getMockParsedMessage({ id });
          throw notFound();
        },
        listIds: async ({ folder }) => ({
          messages: folder === "sent" ? [{ id: "sa-1", threadId: "t" }] : [],
        }),
        getMessagesBatch: async () => {
          throw tooManyRequests(otherProvider);
        },
      });
      behaviours.set("p-c", {
        getMessage: async (id) => {
          if (id === "sa-2") return getMockParsedMessage({ id });
          throw notFound();
        },
        listIds: async ({ folder }) => ({
          messages: folder === "sent" ? [{ id: "sa-2", threadId: "t" }] : [],
        }),
        getMessagesBatch: batchOfC,
      });

      const result = await run();

      expect(limitKeys()).toEqual(["p-b"]);
      expect(result.mailboxes["p-b"].notChecked).not.toBeNull();
      expect(result.mailboxes["p-a"].notChecked).toBeNull();
      expect(result.mailboxes["p-c"].notChecked).toBeNull();
      expect(batchOfC).toHaveBeenCalled();
    });

    it("asks no more lookups of a home mailbox that answered 429", async () => {
      await seedPerson({ "p-a": "google" });
      const ids = Array.from({ length: 12 }, (_, i) => `sa-${i}`);
      for (const id of ids) await seedSend("p-a", id);
      const asked = vi.fn();
      behaviours.set("p-a", {
        getMessage: async (id) => {
          asked(id);
          throw tooManyRequests("google");
        },
      });

      const result = await run();

      expect(asked.mock.calls.length).toBeLessThanOrEqual(5);
      expect(result.mailboxes["p-a"].notChecked).not.toBeNull();
      expect(result.mailboxes["p-a"].sentNotFound).toBe(0);
    });

    it("asks a limited other mailbox no more, and the home mailbox for all", async () => {
      await seedPerson({ "p-a": "google", "p-b": "google" });
      const ids = Array.from({ length: 12 }, (_, i) => `sa-${i}`);
      for (const id of ids) await seedSend("p-a", id);
      const askedHome = vi.fn();
      const askedOther = vi.fn();
      behaviours.set("p-a", {
        getMessage: async (id) => {
          askedHome(id);
          throw notFound();
        },
      });
      behaviours.set("p-b", {
        getMessage: async (id) => {
          askedOther(id);
          throw tooManyRequests("google");
        },
      });

      const result = await run();

      expect(askedHome).toHaveBeenCalledTimes(12);
      expect(askedOther.mock.calls.length).toBeLessThanOrEqual(5);
      expect(result.mailboxes["p-a"].notChecked).not.toBeNull();
      expect(result.mailboxes["p-a"].sentNotFound).toBe(0);
    });

    it("keeps a mailbox's limit for every job of the run", async () => {
      await seedPerson({ "p-a": "google", "p-b": "google", "p-d": "google" });
      await seedSend("p-a", "sa-1");
      await seedSend("p-d", "sd-1");
      let callsToB = 0;
      let release: () => void = () => {};
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      behaviours.set("p-b", {
        getMessage: async () => {
          callsToB++;
          throw tooManyRequests("google");
        },
        listIds: async () => {
          callsToB++;
          return { messages: [] };
        },
      });
      behaviours.set("p-d", {
        listIds: async ({ folder, maxResults }) => {
          if (folder === "sent" && maxResults !== 1) await held;
          return { messages: [] };
        },
      });

      const running = run();
      let callsAtRelease = -1;
      try {
        await vi.waitFor(() => expect(limitKeys()).toContain("p-b"), {
          timeout: 3000,
        });
        state.redis.delete("email-provider-rate-limit:p-b");
        callsAtRelease = callsToB;
      } finally {
        release();
      }
      await running;

      expect(callsToB).toBe(callsAtRelease);
    });

    it("makes only the sender whose copies could not be read not checked", async () => {
      await seedPerson({ "p-a": "google", "p-b": "google" });
      await seedSend("p-a", "s1");
      await seedSend("p-a", "s2");
      const batchOfB = vi.fn(async () => []);
      behaviours.set("p-a", {
        listIds: async ({ folder }) => ({
          messages: folder === "sent" ? [{ id: "s1", threadId: "t" }] : [],
        }),
        getMessagesBatch: async () => {
          throw tooManyRequests("google");
        },
      });
      behaviours.set("p-b", {
        getMessage: async (id) => {
          if (id === "s2") return getMockParsedMessage({ id });
          throw notFound();
        },
        listIds: async ({ folder }) => ({
          messages: folder === "sent" ? [{ id: "s2", threadId: "t" }] : [],
        }),
        getMessagesBatch: batchOfB,
      });

      const result = await run();

      expect(result.mailboxes["p-a"].notChecked).not.toBeNull();
      expect(result.mailboxes["p-b"].notChecked).toBeNull();
      expect(batchOfB).toHaveBeenCalled();
    });

    it("makes a sender found but not read not checked when time runs out in a later lookup", async () => {
      await seedPerson({ "p-a": "google", "p-b": "google" });
      for (let i = 0; i < 6; i++) await seedSend("p-a", `s${i}`);
      behaviours.set("p-a", {
        getMessage: async (id) => {
          if (id === "s5") return new Promise(() => {});
          throw notFound();
        },
      });
      behaviours.set("p-b", {
        getMessage: async (id) => {
          if (id !== "s5") return getMockParsedMessage({ id });
          throw notFound();
        },
      });

      const result = await Promise.race([runFor(1500), afterMs(10_000)]);

      expect(result.mailboxes["p-b"].notChecked).toBe("OutOfTime");
    });

    it("makes a sender whose copy read hangs not checked", async () => {
      await seedPerson({ "p-a": "google", "p-b": "google" });
      await seedSend("p-a", "s1");
      behaviours.set("p-b", {
        getMessage: async (id) => getMockParsedMessage({ id }),
        listIds: async ({ folder }) => ({
          messages: folder === "sent" ? [{ id: "s1", threadId: "t" }] : [],
        }),
        getMessagesBatch: () => new Promise(() => {}),
      });

      const result = await Promise.race([runFor(1500), afterMs(10_000)]);

      expect(result.mailboxes["p-b"].notChecked).toBe("OutOfTime");
    });

    it("reports a left-out mailbox whose database count hangs", async () => {
      await prisma.rule.deleteMany({ where: { emailAccountId: "daily-a" } });
      const original = prisma.emailSendOperation.findMany.bind(
        prisma.emailSendOperation,
      ) as (args: any) => unknown;
      const spy = vi
        .spyOn(prisma.emailSendOperation as any, "findMany")
        .mockImplementation(((args: any) =>
          args?.where?.emailAccountId === "daily-a" &&
          args.where.status === EmailSendOperationStatus.SENT
            ? new Promise(() => {})
            : original(args)) as never);
      let result: Awaited<ReturnType<typeof run>>;
      try {
        result = await Promise.race([runFor(1500), afterMs(10_000)]);
      } finally {
        spy.mockRestore();
      }

      expect(result.total.leftOut.nothingOn).toBe(1);
      expect(result.mailboxes["daily-a"].notChecked).toBe("OutOfTime");
      expect(captureException).toHaveBeenCalledTimes(1);
    });

    it("reports a left-out mailbox whose send check hangs", async () => {
      await prisma.rule.deleteMany({ where: { emailAccountId: "daily-a" } });
      await seedSend("daily-a", "sa-1");
      behaviours.set("daily-a", {
        listIds: async ({ folder }) =>
          folder === "sent" ? new Promise(() => {}) : { messages: [] },
      });

      const result = await Promise.race([runFor(1500), afterMs(10_000)]);

      expect(result.total.leftOut.nothingOn).toBe(1);
      expect(result.mailboxes["daily-a"].notChecked).toBe("OutOfTime");
      expect(captureException).toHaveBeenCalledTimes(1);
    });

    it("ends on time when the mailbox list never answers, and a late answer does nothing", async () => {
      inbox.push({ id: "m-1", receivedAt: new Date(Date.now() - 3 * HOUR) });
      const original = prisma.emailAccount.findMany.bind(
        prisma.emailAccount,
      ) as (args: any) => Promise<unknown>;
      let answer: (value: unknown) => void = () => {};
      const spy = vi
        .spyOn(prisma.emailAccount as any, "findMany")
        .mockImplementation(((args: any) =>
          args?.select?.rules
            ? new Promise((resolve) => {
                answer = resolve;
              })
            : original(args)) as never);
      try {
        await expect(
          Promise.race([runFor(1000), afterMs(8000)]),
        ).rejects.toMatchObject({ name: "OutOfTime" });
        answer(await original({ select: { id: true } }));
        await new Promise((resolve) => setTimeout(resolve, 300));
      } finally {
        spy.mockRestore();
      }

      expect(await prisma.mailWork.count()).toBe(0);
    });

    it("makes every mailbox not checked when the migration read never answers", async () => {
      inbox.push({ id: "m-1", receivedAt: new Date(Date.now() - 3 * HOUR) });
      const original = prisma.$queryRaw.bind(prisma) as (...args: any[]) => any;
      let answer: (value: unknown) => void = () => {};
      const spy = vi.spyOn(prisma as any, "$queryRaw").mockImplementation(((
        strings: any,
        ...values: unknown[]
      ) =>
        values.includes(MIGRATION_NAME)
          ? new Promise((resolve) => {
              answer = resolve;
            })
          : original(strings, ...values)) as never);
      let result: Awaited<ReturnType<typeof run>>;
      try {
        result = await Promise.race([runFor(1000), afterMs(8000)]);
        answer([{ finished_at: new Date(Date.now() - 10 * DAY) }]);
        await new Promise((resolve) => setTimeout(resolve, 300));
      } finally {
        spy.mockRestore();
      }

      for (const id of boxes) {
        expect(result.mailboxes[id].notChecked).toBe("OutOfTime");
      }
      expect(await prisma.mailWork.count()).toBe(0);
      expect(captureException).toHaveBeenCalledTimes(1);
    });
  });

  describe("refusals", () => {
    const hours3 = () => new Date(Date.now() - 3 * HOUR);

    it("refuses a mailbox with a stored rate limit, without a provider call", async () => {
      state.redis.set(
        "email-provider-rate-limit:daily-a",
        JSON.stringify({
          provider: "google",
          retryAt: new Date(Date.now() + HOUR).toISOString(),
          detectedAt: new Date().toISOString(),
        }),
      );
      inbox.push({ id: "m-1", receivedAt: hours3() });

      const result = await run();

      expect(result.mailboxes["daily-a"].notChecked).toBe("RateLimited");
      expect(
        vi
          .mocked(createEmailProvider)
          .mock.calls.some(([args]) => args.emailAccountId === "daily-a"),
      ).toBe(false);
      expect(result.mailboxes["daily-b"].notChecked).toBeNull();
    });

    it.each([
      "inbox",
      "sent",
    ] as const)("makes a mailbox with more %s ids than the limit not checked", async (folder) => {
      const list = folder === "inbox" ? inbox : sent;
      for (let i = 0; i < 2001; i++) {
        list.push({ id: `many-${i}`, receivedAt: hours3() });
      }

      const result = await run();

      expect(result.mailboxes["daily-a"]).toMatchObject({
        arrived: 0,
        missed: 0,
        notChecked: "TooManyMessages",
      });
      expect(await prisma.mailWork.count()).toBe(0);
    });

    it("makes a mailbox not checked when Redis fails halfway through the marks", async () => {
      for (let i = 0; i < 45; i++) {
        inbox.push({ id: `m-${i}`, receivedAt: hours3() });
      }
      let reads = 0;
      state.onGet = (key) => {
        if (key.startsWith("message-") && ++reads > 25) {
          throw new Error("Redis unavailable");
        }
      };

      const result = await run();

      expect(result.mailboxes["daily-a"]).toMatchObject({
        missed: 0,
        notChecked: "Error",
      });
      expect(await prisma.mailWork.count()).toBe(0);
    });

    it("ends on time when a provider call never answers, and a late answer changes nothing", async () => {
      await seedWork("daily-b");
      let answer: (value: { messages: never[] }) => void = () => {};
      behaviours.set("daily-a", {
        listIds: () =>
          new Promise((resolve) => {
            answer = resolve as typeof answer;
          }),
      });
      inbox.push({ id: "m-late", receivedAt: hours3() });

      const result = await Promise.race([runFor(1500), afterMs(10_000)]);
      answer({ messages: [] });
      await new Promise((resolve) => setTimeout(resolve, 300));

      expect(result.mailboxes["daily-a"].notChecked).toBe("OutOfTime");
      expect(result.mailboxes["daily-b"]).toMatchObject({
        sent: 3,
        uncertain: 1,
      });
      expect(
        await prisma.mailWork.count({ where: { emailAccountId: "daily-a" } }),
      ).toBe(0);
    });

    it("starts no database read when the last listing of arrived mail answers late", async () => {
      let answer: (value: { messages: never[] }) => void = () => {};
      const recentFrom = Date.now() - HOUR;
      let hung = false;
      behaviours.set("daily-a", {
        listIds: async (args) => {
          const { folder, after } = args as { folder: string; after: Date };
          const recent = after.getTime() > recentFrom;
          if (folder === "sent" && recent) {
            hung = true;
            return new Promise((resolve) => {
              answer = resolve as typeof answer;
            });
          }
          return {
            messages:
              folder === "inbox" && !recent
                ? [{ id: "m-late", threadId: "t" }]
                : [],
          };
        },
      });
      const reads = watchReadsOf("daily-a");

      const result = await Promise.race([runFor(1500), afterMs(10_000)]);
      const before = reads.count();
      answer({ messages: [] });
      await new Promise((resolve) => setTimeout(resolve, 300));
      reads.stop();

      expect(hung).toBe(true);
      expect(result.mailboxes["daily-a"].notChecked).toBe("OutOfTime");
      expect(reads.count()).toBe(before);
    });

    it("starts no database read when the last batch of Sent copies answers late", async () => {
      await seedPerson({ "p-a": "google" });
      await seedSend("p-a", "known-1");
      known.add("known-1");
      let answer: (value: unknown[]) => void = () => {};
      behaviours.set("p-a", {
        listIds: async ({ folder }) => ({
          messages:
            folder === "sent"
              ? ["known-1", "copy-1"].map((id) => ({ id, threadId: "t" }))
              : [],
        }),
        getMessagesBatch: () =>
          new Promise((resolve) => {
            answer = resolve;
          }),
      });
      const reads = watchReadsOf("daily-p");

      const result = await Promise.race([runFor(1500), afterMs(10_000)]);
      const before = reads.count();
      const copy = (id: string) =>
        getMockParsedMessage({
          id,
          subject: "Made up subject",
          textPlain: "Made up text",
          internalDate: String(Date.now() - 2 * HOUR),
        });
      answer([copy("known-1"), copy("copy-1")]);
      await new Promise((resolve) => setTimeout(resolve, 300));
      reads.stop();

      expect(result.mailboxes["p-a"].notChecked).toBe("OutOfTime");
      expect(reads.count()).toBe(before);
    });

    describe("time used up in the middle of a mailbox", () => {
      let elapsed = 0;
      const runWithClock = (random = () => 0) => {
        const now = new Date();
        return runMailDailyCheck({
          now,
          clock: createRunClock(now, () => elapsed),
          random,
        });
      };
      beforeEach(() => {
        elapsed = 0;
      });

      it("between two list pages", async () => {
        inbox.push({ id: "m-1", receivedAt: hours3() });
        behaviours.set("daily-a", {
          listIds: async () => {
            elapsed = HOUR;
            return {
              messages: [{ id: "m-1", threadId: "t" }],
              nextPageToken: "next",
            } as never;
          },
        });

        const result = await runWithClock();

        expect(result.mailboxes["daily-a"]).toMatchObject({
          arrived: 0,
          missed: 0,
          notChecked: "OutOfTime",
        });
        expect(await prisma.mailWork.count()).toBe(0);
      });

      it("between two batches of getMessage calls", async () => {
        for (let i = 0; i < 6; i++) await seedSend("daily-a", `gone-${i}`);
        behaviours.set("daily-a", {
          getMessage: async () => {
            elapsed = HOUR;
            throw notFound();
          },
        });

        const result = await runWithClock();

        expect(result.mailboxes["daily-a"]).toMatchObject({
          sentNotFound: 5,
          notChecked: "OutOfTime",
        });
      });

      it("between two batches of mark reads", async () => {
        for (let i = 0; i < 45; i++) {
          inbox.push({ id: `m-${i}`, receivedAt: hours3() });
        }
        state.onGet = (key) => {
          if (key.startsWith("message-")) elapsed = HOUR;
        };

        const result = await runWithClock();

        expect(result.mailboxes["daily-a"]).toMatchObject({
          arrived: 0,
          missed: 0,
          notChecked: "OutOfTime",
        });
        expect(await prisma.mailWork.count()).toBe(0);
      });

      it.each([
        0, 0.99,
      ])("between mailboxes: the rest are not checked and finished counts show (shuffle %s)", async (shuffle) => {
        await prisma.rule.deleteMany({ where: { emailAccountId: "daily-c" } });
        await seedWork("daily-a");
        await seedWork("daily-c");
        state.onGet = (key) => {
          if (key.startsWith("email-provider-rate-limit:")) elapsed = HOUR;
        };

        const result = await runWithClock(() => shuffle);

        expect(result.total.leftOut.nothingOn).toBe(1);
        expect(result.mailboxes["daily-a"]).toMatchObject({
          uncertain: 1,
          notChecked: "OutOfTime",
        });
        expect(result.mailboxes["daily-b"].notChecked).toBe("OutOfTime");
        expect(result.mailboxes["daily-c"].uncertain).toBe(1);
        expect(captureException).toHaveBeenCalledTimes(1);
      });
    });

    it("leaves out a mailbox with no plan, and one with no AI access", async () => {
      state.bypassPremium = false;
      const premium = await prisma.premium.create({
        data: { tier: "BASIC_MONTHLY", stripeSubscriptionStatus: "active" },
      });
      await prisma.user.update({
        where: { id: "daily-b" },
        data: { premiumId: premium.id },
      });

      const result = await run();

      expect(result.total.leftOut).toMatchObject({ noPlan: 2, noAiAccess: 1 });
      expect(result.total.notChecked).toBe(0);
      expect(captureException).not.toHaveBeenCalled();
      await prisma.user.update({
        where: { id: "daily-b" },
        data: { premiumId: null },
      });
      await prisma.premium.delete({ where: { id: premium.id } });
    });

    it("counts mailboxes whose tokens were cleared by when they were cleared", async () => {
      await prisma.account.updateMany({
        where: { userId: { in: ["daily-a", "daily-b"] } },
        data: { access_token: null, refresh_token: null },
      });
      await prisma.$executeRaw`UPDATE "Account" SET "updatedAt" = ${new Date(Date.now() - 7 * DAY)} WHERE "userId" = 'daily-b'`;

      const result = await run();

      expect(result.mailboxes["daily-a"].notChecked).toBe("Disconnected");
      expect(result.total.leftOut.disconnectedEarlier).toBe(1);
    });

    it("keeps the first error when a mailbox fails twice", async () => {
      await seedSend("daily-a", "gone-1");
      behaviours.set("daily-a", {
        listIds: async ({ folder }) => {
          if (folder === "sent")
            throw Object.assign(new Error("x"), { name: "FirstError" });
          return { messages: [] };
        },
      });
      const original = prisma.scheduledEmail.findMany.bind(
        prisma.scheduledEmail,
      ) as (args: any) => unknown;
      const spy = vi
        .spyOn(prisma.scheduledEmail as any, "findMany")
        .mockImplementation(((args: any) =>
          args?.where?.emailAccountId === "daily-a"
            ? Promise.reject(new Error("second"))
            : original(args)) as never);
      let result: Awaited<ReturnType<typeof run>>;
      try {
        result = await run();
      } finally {
        spy.mockRestore();
      }

      expect(result.total.notChecked).toBe(1);
      expect(result.mailboxes["daily-a"].notChecked).toBe("FirstError");
    });
  });

  describe.each([
    ["google", "microsoft"],
    ["microsoft", "google"],
  ] as const)("sends against %s (the other mailbox is %s)", (home, other) => {
    const withStatus = (provider: "google" | "microsoft", status: number) =>
      provider === "google"
        ? Object.assign(new Error(`Status ${status}`), { status })
        : Object.assign(new Error(`Status ${status}`), { statusCode: status });
    const setup = async () => {
      await seedPerson({ "p-a": home, "p-b": other });
    };

    it("finds a send in the trash, and one sent from the other mailbox", async () => {
      await setup();
      await seedSend("p-a", "in-trash");
      await seedSend("p-a", "from-other");
      behaviours.set("p-a", {
        getMessage: async (id) => {
          if (id === "in-trash") return getMockParsedMessage({ id });
          throw withStatus(home, 404);
        },
      });
      behaviours.set("p-b", {
        getMessage: async (id) => {
          if (id === "from-other") return getMockParsedMessage({ id });
          throw withStatus(other, 404);
        },
      });

      const result = await run();

      expect(result.mailboxes["p-a"]).toMatchObject({
        sent: 2,
        sentNotFound: 0,
        notChecked: null,
      });
    });

    it.each([
      404, 400,
    ] as const)("calls an erased send not found when the other provider answers %s", async (status) => {
      await setup();
      await seedSend("p-a", "erased");
      behaviours.set("p-a", {
        getMessage: async () => {
          throw withStatus(home, 404);
        },
      });
      behaviours.set("p-b", {
        getMessage: async () => {
          throw withStatus(other, status);
        },
      });

      const result = await run();

      expect(result.mailboxes["p-a"]).toMatchObject({
        sentNotFound: 1,
        notChecked: null,
      });
    });

    it.each([
      ["signs in with 401", 401, "create"],
      ["signs in with 400", 400, "create"],
      ["answers 403", 403, "ask"],
      ["answers 429", 429, "ask"],
      ["answers 500", 500, "ask"],
    ] as const)("makes the holder not checked when the other mailbox %s", async (_name, status, where) => {
      await setup();
      await seedSend("p-a", "somewhere");
      behaviours.set("p-a", {
        getMessage: async () => {
          throw withStatus(home, 404);
        },
      });
      behaviours.set("p-b", {
        createError: where === "create" ? withStatus(other, status) : undefined,
        getMessage: async () => {
          throw withStatus(other, status);
        },
      });

      const result = await run();

      expect(result.mailboxes["p-a"].notChecked).not.toBeNull();
      expect(result.mailboxes["p-a"].sentNotFound).toBe(0);
    });

    it.each([
      403, 429, 500,
    ] as const)("makes the holder not checked when the home mailbox answers %s", async (status) => {
      await setup();
      await seedSend("p-a", "somewhere");
      behaviours.set("p-a", {
        getMessage: async () => {
          throw withStatus(home, status);
        },
      });

      const result = await run();

      expect(result.mailboxes["p-a"].notChecked).not.toBeNull();
      expect(result.mailboxes["p-a"].sentNotFound).toBe(0);
    });

    describe("copies in the Sent folder", () => {
      const copy = (id: string, age = 2 * HOUR) =>
        getMockParsedMessage({
          id,
          subject: "Made up subject",
          textPlain: "Made up text",
          internalDate: String(Date.now() - age),
        });
      const listed = (ids: string[]) =>
        ({
          listIds: async ({ folder }: { folder: string }) => ({
            messages:
              folder === "sent" ? ids.map((id) => ({ id, threadId: "t" })) : [],
          }),
        }) as Behaviour;

      it("counts an unknown copy of a known send once", async () => {
        await setup();
        await seedSend("p-a", "known-1");
        behaviours.set("p-a", {
          ...listed(["known-1", "copy-1"]),
          getMessagesBatch: async () => [copy("known-1"), copy("copy-1")],
        });

        const result = await run();

        expect(result.mailboxes["p-a"].sentTwice).toBe(1);
      });

      it.each([
        ["both in the window", 2 * HOUR],
        ["one just outside it", 24 * HOUR + 50 * MINUTE],
      ])("counts two known sends of the same text as none (%s)", async (_name, age) => {
        await setup();
        await seedSend("p-a", "known-1");
        await seedSend("p-a", "known-2");
        behaviours.set("p-a", {
          ...listed(["known-1", "known-2"]),
          getMessagesBatch: async () => [copy("known-1"), copy("known-2", age)],
        });

        const result = await run();

        expect(result.mailboxes["p-a"].sentTwice).toBe(0);
      });
    });
  });

  it.each([
    "google",
    "microsoft",
  ] as const)("checks the sends of a mailbox without rules, and finds a send without an id (%s)", async (provider) => {
    await prisma.account.updateMany({
      where: { userId: "daily-a" },
      data: { provider },
    });
    await prisma.rule.deleteMany({ where: { emailAccountId: "daily-a" } });
    await seedSend("daily-a", "gone");
    await prisma.emailSendOperation.create({
      data: {
        emailAccountId: "daily-a",
        clientMutationId: "no-id",
        payloadHash: "hash",
        status: EmailSendOperationStatus.SENT,
        processingStartedAt: new Date(Date.now() - 3 * HOUR),
        result: {},
      },
    });

    const result = await run();

    expect(result.total.leftOut.nothingOn).toBe(1);
    expect(result.mailboxes["daily-a"]).toMatchObject({
      sent: 1,
      sentNotFound: 1,
      withoutId: 1,
      notChecked: null,
    });
  });

  describe("moved-in mail through the webhooks", () => {
    const at = () => new Date(Date.now() - 2 * HOUR);

    it("marks Gmail mail moved from spam by its label event, saves nothing and runs no rule", async () => {
      inbox.push({ id: "m-from-spam", receivedAt: at() });
      known.add("m-from-spam");

      await gmailLabelAdded("daily-a", "m-from-spam");
      const result = await run();

      expect(result.mailboxes["daily-a"]).toMatchObject({
        arrived: 1,
        movedIn: 1,
        missed: 0,
        notChecked: null,
      });
      expect(runRules).not.toHaveBeenCalled();
      expect(
        await prisma.mailWork.count({ where: savedRow("m-from-spam") }),
      ).toBe(0);
    });

    it("goes on with the Gmail label event when the moved mark can't be written", async () => {
      vi.mocked(redis.set).mockRejectedValueOnce(new Error("Redis down"));

      await expect(gmailLabelAdded("daily-a", "m-from-spam")).resolves.toBe(
        "handled",
      );
      expect(redis.set).toHaveBeenCalledWith(
        "message-moved-in:daily-a@example.invalid:m-from-spam",
        "1",
        expect.anything(),
      );
      expect(runRules).not.toHaveBeenCalled();
    });

    it("counts Outlook mail moved into the inbox as handled through the webhook", async () => {
      await prisma.account.updateMany({
        where: { userId: "daily-a" },
        data: { provider: "microsoft" },
      });
      inbox.push({ id: "m-moved", receivedAt: at() });
      known.add("m-moved");

      // Graph tells of a move into the inbox as a change to /me/messages.
      await processOutlookHistory({
        emailAddress: "daily-a@example.invalid",
        resourceData: { id: "m-moved" },
        isNewMessage: false,
        logger: createTestLogger(),
      });
      const result = await run();

      expect(runRules).toHaveBeenCalledTimes(1);
      expect(result.mailboxes["daily-a"]).toMatchObject({
        arrived: 1,
        handled: 1,
        movedIn: 0,
        missed: 0,
        notChecked: null,
      });
      expect(await prisma.mailWork.count({ where: savedRow("m-moved") })).toBe(
        0,
      );
    });

    it("counts Outlook mail moved into the inbox without the webhook as missed, and saves it", async () => {
      await prisma.account.updateMany({
        where: { userId: "daily-a" },
        data: { provider: "microsoft" },
      });
      inbox.push({ id: "m-moved", receivedAt: at() });

      const result = await run();

      expect(result.mailboxes["daily-a"]).toMatchObject({
        arrived: 1,
        handled: 0,
        movedIn: 0,
        missed: 1,
      });
      expect(await prisma.mailWork.count({ where: savedRow("m-moved") })).toBe(
        1,
      );
    });

    function savedRow(messageId: string) {
      return { emailAccountId: "daily-a", messageId, givenUpAt: null };
    }

    async function gmailLabelAdded(emailAccountId: string, messageId: string) {
      const emailAccount = await prisma.emailAccount.findUniqueOrThrow({
        where: { id: emailAccountId },
        include: { user: true },
      });
      const provider = await createEmailProvider({
        emailAccountId,
        provider: "google",
        logger: createTestLogger(),
      });
      return processGmailHistoryItem(
        {
          type: HistoryEventType.LABEL_ADDED,
          item: {
            message: { id: messageId, threadId: `thread-${messageId}` },
            labelIds: ["INBOX"],
          },
        },
        {
          history: [],
          spamLearnedThreadIds: new Set(),
          gmail: {} as never,
          provider,
          accessToken: "made-up",
          rules: [],
          hasAutomationRules: true,
          hasAiAccess: true,
          matchingOnly: false,
          emailAccount: emailAccount as never,
        },
        createTestLogger(),
      );
    }
  });

  describe("IMAP mailboxes", () => {
    const imapCalls = () =>
      vi
        .mocked(createEmailProvider)
        .mock.calls.filter(([args]) => args.provider === "imap");

    it("leaves an IMAP mailbox out without a provider call or an alarm, and saves nothing", async () => {
      await seedPerson({ "p-i": "imap" });
      await seedSend("p-i", "sent-imap");

      const result = await run();

      expect(imapCalls()).toHaveLength(0);
      expect(result.total.leftOut.imap).toBe(1);
      expect(result.total.notChecked).toBe(0);
      expect(result.mailboxes["p-i"]).toMatchObject({
        arrived: 0,
        missed: 0,
        sentNotFound: 0,
        notChecked: null,
      });
      expect(
        await prisma.mailWork.count({ where: { emailAccountId: "p-i" } }),
      ).toBe(0);
      expect(captureException).not.toHaveBeenCalled();
    });

    it("counts a send that may lie only in an IMAP mailbox as notInImap, without an alarm", async () => {
      await seedPerson({ "p-a": "google", "p-i": "imap" });
      await seedSend("p-a", "sent-elsewhere");

      const result = await run();

      expect(imapCalls()).toHaveLength(0);
      expect(result.mailboxes["p-a"]).toMatchObject({
        sentNotFound: 0,
        notInImap: 1,
        notChecked: null,
      });
      expect(result.total.notInImap).toBe(1);
      expect(captureException).not.toHaveBeenCalled();
    });

    it("still counts a send that no mailbox holds as sentNotFound when no IMAP mailbox is left", async () => {
      await seedPerson({ "p-a": "google", "p-b": "microsoft" });
      await seedSend("p-a", "sent-nowhere");

      const result = await run();

      expect(result.mailboxes["p-a"]).toMatchObject({
        sentNotFound: 1,
        notInImap: 0,
      });
      expect(captureException).toHaveBeenCalledTimes(1);
    });
  });

  it("never opens a mailbox of another person, and does not know their ids", async () => {
    await seedSend("daily-a", "gone");
    await seedSend("daily-b", "stored-for-two");
    inbox.length = 0;
    sent.push({ id: "copy-1", receivedAt: new Date(Date.now() - 2 * HOUR) });
    const messages = ["stored-for-two", "copy-1"].map((id) =>
      getMockParsedMessage({
        id,
        subject: "Made up subject",
        textPlain: "Made up text",
        internalDate: String(Date.now() - 2 * HOUR),
      }),
    );
    behaviours.set("daily-a", { getMessagesBatch: async () => messages });

    const result = await run();

    const opened = vi
      .mocked(createEmailProvider)
      .mock.calls.filter(([args]) => args.emailAccountId === "daily-b");
    // Only its own jobs (arrived mail and sends) open it; a send of person 1 never does.
    expect(result.mailboxes["daily-a"].sentNotFound).toBe(1);
    expect(result.mailboxes["daily-a"].sentTwice).toBe(0);
    expect(opened.length).toBeLessThanOrEqual(2);
  });

  describe("days and mailboxes", () => {
    const ago = (ms: number) => new Date(Date.now() - ms);

    it("does not count mail that arrives between the two listings", async () => {
      let calls = 0;
      behaviours.set("daily-a", {
        listIds: async ({ folder }) => {
          if (folder === "sent") return { messages: [] };
          calls++;
          return {
            messages:
              calls === 1
                ? [{ id: "m-1", threadId: "t" }]
                : [{ id: "m-new", threadId: "t" }],
          };
        },
      });

      const result = await run();

      expect(result.mailboxes["daily-a"]).toMatchObject({
        arrived: 1,
        missed: 1,
      });
    });

    it("leaves no mail out between two runs 24:05 hours apart", async () => {
      inbox.push({ id: "m-early", receivedAt: ago(3 * HOUR) });
      inbox.push({ id: "m-overlap", receivedAt: ago(35 * MINUTE) });
      inbox.push({ id: "m-late", receivedAt: ago(20 * MINUTE) });
      const first = await run();
      await prisma.executedRule.create({
        data: {
          messageId: "m-overlap",
          threadId: "t",
          status: ExecutedRuleStatus.APPLIED,
          automated: true,
          emailAccountId: "daily-a",
        },
      });
      const later = new Date(Date.now() + DAY + 5 * MINUTE);
      const second = await runMailDailyCheck({
        now: later,
        clock: createRunClock(later),
      });

      expect(first.mailboxes["daily-a"].arrived).toBe(2);
      expect(second.mailboxes["daily-a"].arrived).toBe(2);
      // m-overlap was missed on day 1 and handled since: not missed on day 2.
      expect(second.mailboxes["daily-a"]).toMatchObject({
        handled: 1,
        missed: 1,
      });
    });

    it("does not count mail from before the mailbox was added", async () => {
      await prisma.emailAccount.update({
        where: { id: "daily-a" },
        data: { createdAt: ago(2 * HOUR) },
      });
      inbox.push({ id: "m-before", receivedAt: ago(3 * HOUR) });
      inbox.push({ id: "m-after", receivedAt: ago(HOUR) });

      expect((await run()).mailboxes["daily-a"].arrived).toBe(1);
    });

    it("does not count mail from before the oldest enabled rule when filing is off", async () => {
      await prisma.rule.updateMany({
        where: { emailAccountId: "daily-a" },
        data: { createdAt: ago(2 * HOUR) },
      });
      inbox.push({ id: "m-before", receivedAt: ago(3 * HOUR) });
      inbox.push({ id: "m-after", receivedAt: ago(HOUR) });

      expect((await run()).mailboxes["daily-a"].arrived).toBe(1);
    });

    it("counts sent mail only in a mailbox that only matches", async () => {
      await prisma.rule.deleteMany({ where: { emailAccountId: "daily-a" } });
      await prisma.emailAccount.update({
        where: { id: "daily-a" },
        data: { sentMessageOpenTrackingChoice: true },
      });
      inbox.push({ id: "m-in", receivedAt: ago(3 * HOUR) });
      sent.push({ id: "m-out", receivedAt: ago(3 * HOUR) });

      const result = await run();

      expect(result.total.leftOut.nothingOn).toBe(0);
      expect(result.mailboxes["daily-a"].arrived).toBe(1);
    });
  });

  describe("rows of the database", () => {
    const ago = (ms: number) => new Date(Date.now() - ms);
    const seedRule = async (messageId: string) =>
      prisma.executedRule.create({
        data: {
          messageId,
          threadId: "t",
          status: ExecutedRuleStatus.APPLIED,
          automated: true,
          emailAccountId: "daily-a",
        },
      });

    it("counts a rule that ran twice, the first time before the window", async () => {
      const rule = await prisma.rule.findFirstOrThrow({
        where: { emailAccountId: "daily-a" },
      });
      for (const [messageId, at, id] of [
        ["m-1", ago(30 * HOUR), "first"],
        ["m-1", ago(3 * HOUR), "second"],
      ] as const) {
        const executed = await prisma.executedRule.create({
          data: {
            id,
            messageId,
            threadId: "t",
            ruleId: rule.id,
            status: ExecutedRuleStatus.APPLIED,
            automated: true,
            emailAccountId: "daily-a",
          },
        });
        await prisma.executedAction.create({
          data: {
            type: ActionType.REPLY,
            to: "someone@example.invalid",
            executedRuleId: executed.id,
            executedAt: at,
            sentMessageIds: [`sent-${id}`],
          },
        });
        known.add(`sent-${id}`);
      }

      expect((await run()).mailboxes["daily-a"].sentTwice).toBe(1);
    });

    it("counts one forward with several ids as none", async () => {
      const executed = await seedRule("m-1");
      await prisma.executedAction.create({
        data: {
          type: ActionType.FORWARD,
          to: "someone@example.invalid",
          executedRuleId: executed.id,
          executedAt: ago(3 * HOUR),
          sentMessageIds: ["fwd-1", "fwd-2", "fwd-3"],
        },
      });
      for (const id of ["fwd-1", "fwd-2", "fwd-3"]) known.add(id);

      const result = await run();

      expect(result.mailboxes["daily-a"]).toMatchObject({
        sentTwice: 0,
        sentNotFound: 0,
      });
    });

    type Counted = { overdue?: number; uncertain?: number; failed?: number };
    const cases: [string, () => Promise<void>, Counted][] = [
      [
        "send operation processing in the window",
        async () => {
          await prisma.emailSendOperation.create({
            data: {
              emailAccountId: "daily-a",
              clientMutationId: "op",
              payloadHash: "h",
              status: EmailSendOperationStatus.PROCESSING,
              processingStartedAt: ago(3 * HOUR),
            },
          });
        },
        { overdue: 1 },
      ],
      [
        "send operation processing since before the window",
        async () => {
          await prisma.emailSendOperation.create({
            data: {
              emailAccountId: "daily-a",
              clientMutationId: "op",
              payloadHash: "h",
              status: EmailSendOperationStatus.PROCESSING,
              processingStartedAt: ago(26 * HOUR),
            },
          });
        },
        {},
      ],
      [
        "scheduled email pending for over 30 minutes, queued 40 minutes ago",
        () =>
          scheduledEmail("PENDING", { executionQueuedAt: ago(40 * MINUTE) }),
        { overdue: 1 },
      ],
      [
        "scheduled email processing, without a queue time, due 40 minutes ago",
        () => scheduledEmail("PROCESSING", { sendAt: ago(40 * MINUTE) }),
        { overdue: 1 },
      ],
      [
        "scheduled email queued 10 minutes ago, though due long before",
        () =>
          scheduledEmail("PENDING", {
            sendAt: ago(3 * HOUR),
            executionQueuedAt: ago(10 * MINUTE),
          }),
        {},
      ],
      [
        "scheduled email uncertain in the window",
        () => scheduledEmail("UNCERTAIN", { sendAt: ago(3 * HOUR) }),
        { uncertain: 1 },
      ],
      [
        "scheduled email failed in the window",
        () => scheduledEmail("FAILED", { sendAt: ago(3 * HOUR) }),
        { failed: 1 },
      ],
      [
        "scheduled email blocked by sign-in in the window",
        () => scheduledEmail("BLOCKED_AUTH", { sendAt: ago(3 * HOUR) }),
        { failed: 1 },
      ],
      [
        "scheduled email failed before the window",
        () => scheduledEmail("FAILED", { sendAt: ago(30 * HOUR) }),
        {},
      ],
      [
        "sending scheduled action pending for over 30 minutes",
        () =>
          scheduledAction("PENDING", "REPLY", {
            scheduledFor: ago(40 * MINUTE),
          }),
        { overdue: 1 },
      ],
      [
        "sending scheduled action executing in the window",
        () =>
          scheduledAction("EXECUTING", "REPLY", { updatedAt: ago(3 * HOUR) }),
        { overdue: 1 },
      ],
      [
        "sending scheduled action failed in the window",
        () =>
          scheduledAction("FAILED", "REPLY", { scheduledFor: ago(3 * HOUR) }),
        { failed: 1 },
      ],
      [
        "late delayed archive",
        () =>
          scheduledAction("PENDING", "ARCHIVE", {
            scheduledFor: ago(40 * MINUTE),
          }),
        {},
      ],
      [
        "failed delayed archive",
        () =>
          scheduledAction("FAILED", "ARCHIVE", { scheduledFor: ago(3 * HOUR) }),
        {},
      ],
      [
        "sending scheduled action executing since before the window",
        () =>
          scheduledAction("EXECUTING", "REPLY", { updatedAt: ago(26 * HOUR) }),
        {},
      ],
      [
        "sending action started and never finished",
        () => executedAction({ executionStartedAt: ago(3 * HOUR) }),
        { uncertain: 1 },
      ],
      [
        "sending action failed in the window",
        () =>
          executedAction({
            executionStatus: "FAILED",
            executedAt: ago(3 * HOUR),
          }),
        { failed: 1 },
      ],
      [
        "an operation and a scheduled email with one id",
        async () => {
          await prisma.emailSendOperation.create({
            data: {
              emailAccountId: "daily-a",
              clientMutationId: "same",
              payloadHash: "h",
              status: EmailSendOperationStatus.UNCERTAIN,
              processingStartedAt: ago(3 * HOUR),
            },
          });
          await scheduledEmail("FAILED", {
            sendAt: ago(3 * HOUR),
            clientMutationId: "same",
          });
        },
        { uncertain: 1 },
      ],
      [
        "a scheduled action and its executed action",
        async () => {
          const executed = await seedRule("m-shared");
          await scheduledAction("FAILED", "REPLY", {
            scheduledFor: ago(3 * HOUR),
            executed,
          });
          await executedAction({
            executionStatus: "FAILED",
            executedAt: ago(3 * HOUR),
            executed,
          });
        },
        { failed: 1 },
      ],
    ];

    it.each(cases)("counts %s", async (_name, seed, counted) => {
      await seed();

      const result = await run();

      expect(result.mailboxes["daily-a"]).toMatchObject({
        overdue: counted.overdue ?? 0,
        uncertain: counted.uncertain ?? 0,
        failed: counted.failed ?? 0,
        notChecked: null,
      });
    });

    it.each([
      ["always throws", () => Promise.reject(new Error("Send failed"))],
      ["answers retry", () => Promise.resolve({ status: "retry" })],
    ] as const)("counts a scheduled email whose sending %s for over 30 minutes as overdue once", async (_, send) => {
      vi.mocked(executeDurableEmailSend).mockImplementation(send as never);
      const start = ago(45 * MINUTE);
      await prisma.scheduledEmail.create({
        data: {
          emailAccountId: "daily-a",
          clientMutationId: SCHEDULED_ID,
          payloadHash: "h",
          payload: {
            clientMutationId: SCHEDULED_ID,
            threadId: "t",
            sendAt: start.toISOString(),
            remindAt: null,
            messageIds: ["m-1"],
            email: {
              to: "someone@example.invalid",
              subject: "Made up",
              messageHtml: "<p>Made up</p>",
            },
          },
          sendAt: start,
        },
      });
      const logger = createTestLogger();
      for (let at = start.getTime(); at <= Date.now(); at += 6 * MINUTE) {
        await processDueScheduledEmails(logger, new Date(at));
      }

      expect(executeDurableEmailSend).toHaveBeenCalled();
      expect((await run()).mailboxes["daily-a"]).toMatchObject({
        overdue: 1,
        uncertain: 0,
        failed: 0,
      });
    });

    async function scheduledEmail(
      status: string,
      data: {
        sendAt?: Date;
        executionQueuedAt?: Date;
        clientMutationId?: string;
      },
    ) {
      await prisma.scheduledEmail.create({
        data: {
          emailAccountId: "daily-a",
          clientMutationId: data.clientMutationId ?? `mail-${status}`,
          payloadHash: "h",
          payload: {},
          sendAt: data.sendAt ?? ago(3 * HOUR),
          executionQueuedAt: data.executionQueuedAt,
          status: status as never,
        },
      });
    }

    async function scheduledAction(
      status: string,
      actionType: string,
      data: {
        scheduledFor?: Date;
        updatedAt?: Date;
        executed?: { id: string; messageId: string };
      },
    ) {
      const executed = data.executed ?? (await seedRule("m-sa"));
      await prisma.scheduledAction.create({
        data: {
          emailAccountId: "daily-a",
          executedRuleId: executed.id,
          actionType: actionType as never,
          messageId: executed.messageId,
          threadId: "t",
          scheduledFor: data.scheduledFor ?? ago(3 * HOUR),
          updatedAt: data.updatedAt,
          status: status as never,
          to: "someone@example.invalid",
        },
      });
    }

    async function executedAction(data: {
      executionStartedAt?: Date;
      executionStatus?: string;
      executedAt?: Date;
      executed?: { id: string; messageId: string };
    }) {
      const executed = data.executed ?? (await seedRule("m-ea"));
      await prisma.executedAction.create({
        data: {
          type: ActionType.REPLY,
          to: "someone@example.invalid",
          executedRuleId: executed.id,
          executionStartedAt: data.executionStartedAt,
          executionStatus: data.executionStatus as never,
          executedAt: data.executedAt,
        },
      });
    }
  });

  it.each([
    "google",
    "microsoft",
  ] as const)("saves missed mail, which the mail work handles (%s)", async (provider) => {
    await prisma.account.updateMany({
      where: { userId: "daily-a" },
      data: { provider },
    });
    inbox.push({ id: "m-missed", receivedAt: new Date(Date.now() - 3 * HOUR) });
    known.add("m-missed");

    const result = await run();
    expect(result.mailboxes["daily-a"].missed).toBe(1);
    await requestMailCheck({
      emailAccountId: "daily-a",
      from: new Date(Date.now() - 24 * HOUR),
    });
    await runMailWork(createRunClock(new Date(), undefined, 200_000));

    expect(
      vi
        .mocked(runRules)
        .mock.calls.filter(([args]) => args.emailAccount.id === "daily-a"),
    ).toHaveLength(1);
    expect(
      await prisma.mailWork.count({
        where: { emailAccountId: "daily-a", messageId: "m-missed" },
      }),
    ).toBe(0);
  });

  it.each([
    "google",
    "microsoft",
  ] as const)("runs no rule on missed mail older than 24 hours (%s)", async (provider) => {
    await prisma.account.updateMany({
      where: { userId: "daily-a" },
      data: { provider },
    });
    inbox.push({ id: "m-missed", receivedAt: new Date(Date.now() - 3 * HOUR) });
    known.add("m-missed");
    await run();

    const later = new Date(Date.now() + 25 * HOUR);
    await runMailWork(createRunClock(later, undefined, 200_000));

    expect(runRules).not.toHaveBeenCalled();
  });

  describe("alarms and the log line", () => {
    const seeds: [string, () => Promise<void>][] = [
      [
        "missed",
        async () => {
          inbox.push({
            id: "m-1",
            receivedAt: new Date(Date.now() - 3 * HOUR),
          });
        },
      ],
      [
        "sentNotFound",
        async () => {
          await seedSend("daily-a", "gone");
        },
      ],
      [
        "overdue",
        async () => {
          await prisma.emailSendOperation.create({
            data: {
              emailAccountId: "daily-a",
              clientMutationId: "op",
              payloadHash: "h",
              status: EmailSendOperationStatus.PROCESSING,
              processingStartedAt: new Date(Date.now() - 3 * HOUR),
            },
          });
        },
      ],
      [
        "uncertain",
        async () => {
          await prisma.emailSendOperation.create({
            data: {
              emailAccountId: "daily-a",
              clientMutationId: "op",
              payloadHash: "h",
              status: EmailSendOperationStatus.UNCERTAIN,
              processingStartedAt: new Date(Date.now() - 3 * HOUR),
            },
          });
        },
      ],
      [
        "failed",
        async () => {
          await prisma.scheduledEmail.create({
            data: {
              emailAccountId: "daily-a",
              clientMutationId: "mail",
              payloadHash: "h",
              payload: {},
              sendAt: new Date(Date.now() - 3 * HOUR),
              status: "FAILED",
            },
          });
        },
      ],
      [
        "sentTwice",
        async () => {
          const rule = await prisma.rule.findFirstOrThrow({
            where: { emailAccountId: "daily-a" },
          });
          for (const id of ["first", "second"]) {
            const executed = await prisma.executedRule.create({
              data: {
                id,
                messageId: "m-1",
                threadId: "t",
                ruleId: rule.id,
                status: ExecutedRuleStatus.APPLIED,
                automated: true,
                emailAccountId: "daily-a",
              },
            });
            await prisma.executedAction.create({
              data: {
                type: ActionType.REPLY,
                to: "someone@example.invalid",
                executedRuleId: executed.id,
                executedAt: new Date(Date.now() - 3 * HOUR),
                sentMessageIds: [`sent-${id}`],
              },
            });
            known.add(`sent-${id}`);
          }
        },
      ],
      [
        "notChecked",
        async () => {
          await prisma.account.updateMany({
            where: { userId: "daily-a" },
            data: { disconnectedAt: new Date(Date.now() - HOUR) },
          });
        },
      ],
    ];

    it.each(seeds)("raises one alarm for %s alone", async (_name, seed) => {
      await seed();

      await run();

      expect(captureException).toHaveBeenCalledTimes(1);
    });

    it.each([
      [
        "moved-in mail only",
        async () => {
          // The inbox is shared by the three mailboxes.
          for (const id of boxes)
            state.redis.set(
              `message-moved-in:${id}@example.invalid:m-moved`,
              "1",
            );
          inbox.push({
            id: "m-moved",
            receivedAt: new Date(Date.now() - 3 * HOUR),
          });
        },
      ],
      [
        "a send without an id only",
        async () => {
          await prisma.emailSendOperation.create({
            data: {
              emailAccountId: "daily-a",
              clientMutationId: "no-id",
              payloadHash: "h",
              status: EmailSendOperationStatus.SENT,
              processingStartedAt: new Date(Date.now() - 3 * HOUR),
              result: {},
            },
          });
        },
      ],
      [
        "a left-out mailbox only",
        async () => {
          await prisma.rule.deleteMany({
            where: { emailAccountId: "daily-a" },
          });
        },
      ],
      ["zeros", async () => {}],
    ])("raises no alarm for %s", async (_name, seed) => {
      await seed();

      await run();

      expect(captureException).not.toHaveBeenCalled();
    });

    it("logs the daily line exactly once per run", async () => {
      const lines = vi.spyOn(console, "log");
      let logged: unknown[][] = [];
      try {
        await run();
        await prisma.rule.deleteMany({ where: { emailAccountId: "daily-a" } });
        await run();
      } finally {
        logged = lines.mock.calls.filter(([line]) =>
          String(line).includes("Daily mail check"),
        );
        lines.mockRestore();
      }

      expect(logged).toHaveLength(2);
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
  await prisma.user.deleteMany({
    where: { id: { in: [...boxes, "daily-p"] } },
  });
}

/** Mailboxes of one person, each with its own provider. */
async function seedPerson(
  mailboxes: Record<string, "google" | "microsoft" | "imap">,
) {
  await prisma.user.create({
    data: { id: "daily-p", email: "owner-daily-p@example.invalid" },
  });
  for (const [id, provider] of Object.entries(mailboxes)) {
    const account = await prisma.account.create({
      data: {
        userId: "daily-p",
        provider,
        providerAccountId: id,
        access_token: "made-up",
        refresh_token: "made-up",
        expires_at: new Date(Date.now() + DAY),
      },
    });
    await prisma.emailAccount.create({
      data: {
        id,
        email: `${id}@example.invalid`,
        userId: "daily-p",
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
}

async function seedSend(emailAccountId: string, messageId: string) {
  await prisma.emailSendOperation.create({
    data: {
      emailAccountId,
      clientMutationId: messageId,
      payloadHash: "hash",
      status: EmailSendOperationStatus.SENT,
      processingStartedAt: new Date(Date.now() - 3 * HOUR),
      result: { messageId, threadId: "t" },
    },
  });
}

const notFound = () => new Error("Requested entity was not found.");

function tooManyRequests(provider: "google" | "microsoft") {
  return provider === "google"
    ? Object.assign(new Error("Too many requests"), { status: 429 })
    : Object.assign(new Error("Too many requests"), { statusCode: 429 });
}

function limitKeys() {
  return vi
    .mocked(redis.set)
    .mock.calls.map(([key]) => String(key))
    .filter((key) => key.startsWith("email-provider-rate-limit:"))
    .map((key) => key.split(":")[1]);
}

function afterMs(ms: number) {
  return new Promise<never>((_, reject) =>
    setTimeout(() => reject(new Error("The test waited too long")), ms),
  );
}

function runFor(waitMs: number) {
  const now = new Date();
  return runMailDailyCheck({ now, clock: createRunClock(now), waitMs });
}

/** Reads that name a mailbox or a person; a late answer must start none. */
function watchReadsOf(id: string) {
  let count = 0;
  const spies: { mockRestore: () => void }[] = [];
  for (const model of ["executedRule", "mailWork", "executedAction"] as const) {
    const delegate = prisma[model] as any;
    const original = delegate.findMany.bind(delegate);
    spies.push(
      vi.spyOn(delegate, "findMany").mockImplementation(((args: unknown) => {
        if (JSON.stringify(args ?? {}).includes(`"${id}"`)) count++;
        return original(args);
      }) as never),
    );
  }
  return {
    count: () => count,
    stop: () => {
      for (const spy of spies) spy.mockRestore();
    },
  };
}

/** The longest array in the arguments of any Prisma read of the run. */
function watchLongestArray() {
  let longest = 0;
  const measure = (value: unknown, depth = 0) => {
    if (depth > 8 || value === null || typeof value !== "object") return;
    if (Array.isArray(value)) longest = Math.max(longest, value.length);
    for (const inner of Object.values(value)) measure(inner, depth + 1);
  };
  const spies: { mockRestore: () => void }[] = [];
  const reads = [
    "emailAccount",
    "emailSendOperation",
    "executedAction",
    "executedRule",
    "mailWork",
    "scheduledAction",
    "scheduledEmail",
  ] as const;
  for (const model of reads) {
    const delegate = prisma[model] as any;
    const original = delegate.findMany.bind(delegate);
    spies.push(
      vi.spyOn(delegate, "findMany").mockImplementation(((args: unknown) => {
        measure(args);
        return original(args);
      }) as never),
    );
  }
  const raw = prisma.$queryRaw.bind(prisma) as (...args: any[]) => unknown;
  spies.push(
    vi.spyOn(prisma as any, "$queryRaw").mockImplementation(((
      strings: unknown,
      ...values: unknown[]
    ) => {
      measure(values);
      return raw(strings, ...values);
    }) as never),
  );
  return {
    value: () => longest,
    stop: () => {
      for (const spy of spies) spy.mockRestore();
    },
  };
}
