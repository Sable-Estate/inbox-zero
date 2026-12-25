import { NextRequest } from "next/server";
import { Client } from "pg";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

const state = vi.hoisted(() => ({
  afterTasks: [] as (() => unknown)[],
  redis: new Map<string, unknown>(),
}));

vi.mock("@/env", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/env")>();
  const settings: Record<string, unknown> = {
    NEXT_PUBLIC_BYPASS_PREMIUM_CHECKS: true,
    MICROSOFT_WEBHOOK_CLIENT_STATE: "made-up-state",
  };
  const env = new Proxy(original.env, {
    get: (target, key) =>
      String(key) in settings
        ? settings[String(key)]
        : Reflect.get(target, key),
  });
  return { ...original, env };
});
// Work after the answer is kept until the test runs it, or drops it as a
// stopped server would.
vi.mock("next/server", async () => ({
  ...(await vi.importActual("next/server")),
  after: (task: () => unknown) => {
    state.afterTasks.push(task);
  },
}));
vi.mock("@/utils/redis", () => ({
  redis: {
    set: vi.fn(async (key: string, value: unknown, options?: { nx?: true }) => {
      if (options?.nx && state.redis.has(key)) return null;
      state.redis.set(key, value);
      return "OK";
    }),
    get: vi.fn(async (key: string) => state.redis.get(key) ?? null),
    eval: vi.fn(async (_script: string, [key]: string[], [token]: string[]) => {
      if (state.redis.get(key) !== token) return 0;
      state.redis.delete(key);
      return 1;
    }),
    exists: vi.fn(async () => 0),
    del: vi.fn(async (key: string) => (state.redis.delete(key) ? 1 : 0)),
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
vi.mock("@/utils/ai/choose-rule/run-rules", () => ({ runRules: vi.fn() }));
vi.mock("@/utils/mailbox-push", () => ({ notifyMailboxChanged: vi.fn() }));
vi.mock("@/utils/posthog", () => ({ trackError: vi.fn() }));
vi.mock("@/utils/gmail/client", () => ({
  getGmailClientWithRefresh: vi.fn().mockResolvedValue({}),
}));
vi.mock("@/utils/gmail/history", () => ({ getHistory: vi.fn() }));

import {
  createMockEmailProvider,
  getMockParsedMessage,
} from "@/__tests__/mocks/email-provider.mock";
import { POST } from "@/app/api/outlook/webhook/route";
import { runRules } from "@/utils/ai/choose-rule/run-rules";
import { createEmailProvider } from "@/utils/email/provider";
import { ProviderRateLimitModeError } from "@/utils/email/rate-limit-mode-error";
import { createRunClock } from "@/utils/engine/run-clock";
import { captureException } from "@/utils/error";
import { getHistory } from "@/utils/gmail/history";
import { createScopedLogger } from "@/utils/logger";
import { runMailWork } from "@/utils/mail-work/run";
import { LOCK_HELD_WAIT_MS, saveMailWork } from "@/utils/mail-work/store";
import prisma from "@/utils/prisma";
import type { ParsedMessage } from "@/utils/types";
import { processHistoryForUser } from "@/utils/webhook/google/process-history";

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const boxes = ["mailwork-a", "mailwork-b", "mailwork-c"];
const SECRETS = [
  "secret-sender@example.invalid",
  "Secret subject",
  "Secret text",
];

let messages: Record<string, Partial<ParsedMessage> | Error>;
let failing: Map<string, Error>;
let logged: string[];

vi.setConfig({ testTimeout: 60_000 });

describe.skipIf(!process.env.RUN_DB_TESTS)("Mail work", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    state.afterTasks = [];
    state.redis.clear();
    messages = {};
    failing = new Map();
    logged = [];
    for (const level of ["log", "error", "warn"] as const) {
      vi.spyOn(console, level).mockImplementation((...args) => {
        logged.push(args.join(" "));
      });
    }
    await cleanup();
    for (const id of boxes) await seedMailbox(id);

    vi.mocked(createEmailProvider).mockImplementation(async ({ provider }) =>
      createMockEmailProvider({
        name: provider,
        isSentMessage: vi.fn(() => false),
        getMessage: vi.fn(async (id: string) => {
          const message = messages[id];
          if (message instanceof Error) throw message;
          return getMockParsedMessage({
            id,
            threadId: `thread-${id}`,
            internalDate: String(Date.now()),
            subject: SECRETS[1],
            textPlain: SECRETS[2],
            headers: {
              from: SECRETS[0],
              to: "user@example.invalid",
              subject: SECRETS[1],
              date: new Date().toISOString(),
            },
            ...message,
          });
        }),
      }),
    );
    // Like the real one: the rule run is on record before anything is sent.
    vi.mocked(runRules).mockImplementation(
      async ({ message, emailAccount }) => {
        const error = failing.get(message.id);
        if (error) throw error;
        await seedRuleRun(emailAccount.id, message.id, "APPLIED");
        return [];
      },
    );
  });
  afterEach(() => {
    vi.mocked(console.log).mockRestore();
    vi.mocked(console.error).mockRestore();
    vi.mocked(console.warn).mockRestore();
  });
  afterAll(async () => {
    await cleanup();
    await prisma.$disconnect();
  });

  it("a run with nothing to do makes one query", async () => {
    await saveMailWork([row("later")], HOUR);
    const statements = await countStatements(() => run());
    expect(statements).toBe(1);
  });

  it("runs a due message, removes its row and keeps mail out of rows and logs", async () => {
    await saveMailWork([row("m1")], 0);
    expect(await prisma.mailWork.findMany({ where: ours })).toEqual([
      {
        ...row("m1"),
        tries: 0,
        nextTryAt: expect.any(Date),
        leaseUntil: null,
        givenUpAt: null,
        lastErrorName: null,
        createdAt: expect.any(Date),
      },
    ]);

    await run();

    expect(ranMessages()).toEqual(["m1"]);
    expect(vi.mocked(runRules).mock.calls[0][0].isTest).toBe(false);
    expect(await openRows()).toEqual([]);
  });

  it("keeps errors that quote mail out of rows and logs", async () => {
    await saveMailWork([row("m1")], 0);
    messages.m1 = new Error(`Could not read ${SECRETS.join(" ")}`);
    await run();
    const saved = JSON.stringify(await openRows());
    expect(saved).toContain('"lastErrorName":"Error"');
    for (const secret of SECRETS) {
      expect(saved).not.toContain(secret);
      expect(logged.join("\n")).not.toContain(secret);
    }
  });

  it("waits longer after each failure", async () => {
    failing.set("m1", new Error("AI unavailable"));
    await saveMailWork([row("m1")], 0);
    const waits: number[] = [];
    let now = new Date();
    for (let i = 0; i < 5; i++) {
      await run(now);
      const [saved] = await openRows();
      expect(saved.tries).toBe(i + 1);
      expect(saved.leaseUntil).toBeNull();
      waits.push(
        Math.round((saved.nextTryAt.getTime() - now.getTime()) / MINUTE),
      );
      now = saved.nextTryAt;
    }
    expect(waits).toEqual([5, 15, 60, 180, 180]);
  });

  it("gives up a message that always fails after 24 hours and reports once", async () => {
    failing.set("m1", new Error("AI unavailable"));
    failing.set("m2", new Error("AI unavailable"));
    const start = new Date();
    messages.m1 = { internalDate: String(start.getTime()) };
    messages.m2 = { internalDate: String(start.getTime()) };
    await saveMailWork([row("m1"), row("m2")], 0, start);

    let now = start;
    while (now.getTime() <= start.getTime() + 2 * DAY) {
      await run(now);
      const [next] = await openRows();
      if (!next) break;
      expect(next.nextTryAt.getTime()).toBeLessThanOrEqual(
        start.getTime() + DAY,
      );
      now = next.nextTryAt;
    }

    const rows = await prisma.mailWork.findMany({ where: ours });
    expect(rows).toHaveLength(2);
    for (const saved of rows) {
      const age = Number(saved.givenUpAt) - start.getTime();
      expect(age).toBeGreaterThanOrEqual(DAY);
      expect(age).toBeLessThan(DAY + MINUTE);
    }
    expect(captureException).toHaveBeenCalledTimes(1);
    expect(captureException).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ emailAccountId: "mailwork-a" }),
    );

    // Kept for 30 days, then gone.
    const runs = vi.mocked(runRules).mock.calls.length;
    expect((await run(new Date(now.getTime() + 29 * DAY))).givenUp).toBe(2);
    expect((await run(new Date(now.getTime() + 31 * DAY))).givenUp).toBe(0);
    expect(runRules).toHaveBeenCalledTimes(runs);
    expect(await prisma.mailWork.count({ where: ours })).toBe(0);
  });

  it("gives up mail that turned a day old while it waited, not old mail", async () => {
    const received = new Date();
    messages.missed = { internalDate: String(received.getTime()) };
    messages.old = { internalDate: String(received.getTime() - 3 * DAY) };
    const saved = new Date(received.getTime() + HOUR);
    await saveMailWork([row("missed"), row("old")], 0, saved);

    await run(new Date(received.getTime() + DAY + MINUTE));

    expect(await prisma.mailWork.findMany({ where: ours })).toEqual([
      expect.objectContaining({
        messageId: "missed",
        givenUpAt: expect.any(Date),
      }),
    ]);
    expect(captureException).toHaveBeenCalledTimes(1);
  });

  it("waits for a held lock, and the message then runs once", async () => {
    state.redis.set("processing-message:mailwork-a@example.invalid:m1", "held");
    await saveMailWork([row("m1")], 0);
    const now = new Date();
    await run(now);
    expect(runRules).not.toHaveBeenCalled();
    const [saved] = await openRows();
    expect(saved.tries).toBe(0);
    expect(saved.nextTryAt.getTime()).toBeGreaterThanOrEqual(
      now.getTime() + LOCK_HELD_WAIT_MS,
    );

    state.redis.clear();
    await run(new Date(now.getTime() + LOCK_HELD_WAIT_MS + MINUTE));
    expect(ranMessages()).toEqual(["m1"]);
    expect(await openRows()).toEqual([]);
  });

  it("removes a row whose message was finished without running it again", async () => {
    state.redis.set("message-done:mailwork-a@example.invalid:m1", "1");
    await saveMailWork([row("m1")], 0);
    await run();
    expect(runRules).not.toHaveBeenCalled();
    expect(await openRows()).toEqual([]);
  });

  it("works on several mailboxes side by side, one run for each", async () => {
    await saveMailWork(
      boxes.flatMap((box) => [row("m1", box), row("m2", box)]),
      0,
    );
    let busy = 0;
    let most = 0;
    const perBox = new Map<string, number>();
    vi.mocked(runRules).mockImplementation(async ({ emailAccount }) => {
      const inBox = (perBox.get(emailAccount.id) ?? 0) + 1;
      expect(inBox).toBe(1);
      perBox.set(emailAccount.id, inBox);
      most = Math.max(most, ++busy);
      await new Promise((resolve) => setTimeout(resolve, 100));
      busy--;
      perBox.set(emailAccount.id, 0);
      return [];
    });

    await Promise.all([run(), run()]);

    expect(runRules).toHaveBeenCalledTimes(6);
    expect(most).toBe(3);
    expect(await openRows()).toEqual([]);
  });

  it("takes a mailbox over once the lease of a stopped run has passed", async () => {
    await saveMailWork([row("m1")], 0);
    await prisma.mailWork.updateMany({
      where: ours,
      data: { leaseUntil: new Date(Date.now() + 2 * MINUTE) },
    });
    await run();
    expect(runRules).not.toHaveBeenCalled();
    await run(new Date(Date.now() + 3 * MINUTE));
    expect(ranMessages()).toEqual(["m1"]);
  });

  it("starts no message once its time is used", async () => {
    await saveMailWork([row("m1"), row("m2")], 0);
    let elapsed = 0;
    vi.mocked(runRules).mockImplementation(async () => {
      elapsed = 200_000;
      return [];
    });
    await runMailWork(createRunClock(new Date(), () => elapsed, 200_000));
    expect(runRules).toHaveBeenCalledTimes(1);
    const [left] = await openRows();
    expect(left).toMatchObject({ tries: 0, leaseUntil: null });
  });

  it("a 429 moves all rows of that mailbox and no other", async () => {
    const retryAt = new Date(Date.now() + 20 * MINUTE);
    failing.set(
      "m1",
      new ProviderRateLimitModeError({ provider: "google", retryAt }),
    );
    failing.set("c1", new Error("AI unavailable"));
    await saveMailWork([row("m1")], 0, new Date(Date.now() - MINUTE));
    await saveMailWork([row("m2"), row("b1", "mailwork-b")], 0);
    await saveMailWork([row("m3"), row("b2", "mailwork-b")], 5 * MINUTE);
    await saveMailWork([row("c1", "mailwork-c")], 0);
    await run();

    expect(ranMessages().sort()).toEqual(["b1", "c1", "m1"]);
    const rows = await openRows();
    const of = (id: string) => rows.filter((r) => r.emailAccountId === id);
    const limited = of("mailwork-a");
    expect(limited.map((r) => r.messageId).sort()).toEqual(["m1", "m2", "m3"]);
    for (const saved of limited) {
      expect(saved.tries).toBe(0);
      expect(
        Math.abs(saved.nextTryAt.getTime() - retryAt.getTime()),
      ).toBeLessThan(2000);
    }
    const tenMinutes = new Date(Date.now() + 10 * MINUTE);
    expect(of("mailwork-b")).toHaveLength(1);
    expect(of("mailwork-c")).toHaveLength(1);
    for (const saved of [...of("mailwork-b"), ...of("mailwork-c")]) {
      expect(saved.nextTryAt.getTime()).toBeLessThan(tenMinutes.getTime());
    }
  });

  it("an account problem stops the mailbox, and all due rows count a try", async () => {
    await saveMailWork([row("m1"), row("m2")], 0);
    messages.m1 = new Error("invalid_grant");
    messages.m2 = new Error("invalid_grant");
    await run();
    expect((await openRows()).map((r) => r.tries)).toEqual([1, 1]);
    const provider = await vi.mocked(createEmailProvider).mock.results[0].value;
    expect(provider.getMessage).toHaveBeenCalledTimes(1);
  });

  it("a mailbox without rules, or disconnected, leaves no rows", async () => {
    await prisma.rule.deleteMany({ where: { emailAccountId: "mailwork-a" } });
    await prisma.account.updateMany({
      where: { userId: "mailwork-b" },
      data: { disconnectedAt: new Date() },
    });
    await saveMailWork([row("m1"), row("m1", "mailwork-b")], 0);
    await saveMailWork([row("m2")], HOUR);
    await run();
    expect(await prisma.mailWork.count({ where: ours })).toBe(0);
    expect(createEmailProvider).not.toHaveBeenCalled();
  });

  it("a mailbox that is deleted takes its rows with it", async () => {
    await saveMailWork([row("m1"), row("m1", "mailwork-b")], 0);
    await prisma.emailAccount.delete({ where: { id: "mailwork-a" } });
    expect((await openRows()).map((r) => r.emailAccountId)).toEqual([
      "mailwork-b",
    ]);
  });

  it("a rule run at APPLYING sends nothing again, and is logged only when no delayed action waits", async () => {
    const cutOff = await seedRuleRun("mailwork-a", "cut", "APPLYING");
    const waiting = await seedRuleRun("mailwork-a", "waiting", "APPLYING");
    await prisma.scheduledAction.create({
      data: {
        executedRuleId: waiting.id,
        actionType: "ARCHIVE",
        messageId: "waiting",
        threadId: "thread-waiting",
        scheduledFor: new Date(Date.now() + HOUR),
        emailAccountId: "mailwork-a",
      },
    });
    await saveMailWork([row("cut"), row("waiting")], 0);

    await run();

    expect(runRules).not.toHaveBeenCalled();
    expect(await openRows()).toEqual([]);
    const lines = logged.filter((l) => l.includes("rule run was cut off"));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(cutOff.id);
  });

  it("removes a message that no longer exists", async () => {
    messages.m1 = new Error("Requested entity was not found.");
    await saveMailWork([row("m1")], 0);
    await run();
    expect(await openRows()).toEqual([]);
    expect(runRules).not.toHaveBeenCalled();
  });

  describe("Outlook", () => {
    beforeEach(async () => {
      await prisma.account.updateMany({
        where: { userId: { in: boxes } },
        data: { provider: "microsoft" },
      });
      for (const id of boxes) {
        await prisma.emailAccount.update({
          where: { id },
          data: { watchEmailsSubscriptionId: `sub-${id}` },
        });
      }
    });

    it("the worker handles a message whose server stopped after the 200", async () => {
      expect((await outlookWebhook([["mailwork-a", "o1"]])).status).toBe(200);
      state.afterTasks = [];
      const [saved] = await openRows();
      expect(saved).toMatchObject({ messageId: "o1", tries: 0 });

      await run();
      expect(runRules).not.toHaveBeenCalled();
      await run(new Date(Date.now() + 7 * MINUTE));
      expect(ranMessages()).toEqual(["o1"]);
      expect(await openRows()).toEqual([]);
    });

    it("saves 20 notifications for three mailboxes with two statements, three with an earlier subscription", async () => {
      const notifications = Array.from(
        { length: 20 },
        (_, i): [string, string] => [boxes[i % 3], `o${i}`],
      );
      expect(await countStatements(() => outlookWebhook(notifications))).toBe(
        2,
      );
      expect(await openRows()).toHaveLength(20);

      await prisma.mailWork.deleteMany({ where: ours });
      await prisma.emailAccount.update({
        where: { id: "mailwork-b" },
        data: {
          watchEmailsSubscriptionId: "sub-new",
          watchEmailsSubscriptionHistory: [
            { subscriptionId: "sub-mailwork-b" },
          ],
        },
      });
      expect(await countStatements(() => outlookWebhook(notifications))).toBe(
        3,
      );
      const rows = await openRows();
      expect(rows).toHaveLength(20);
      expect(
        rows.filter((r) => r.emailAccountId === "mailwork-b"),
      ).toHaveLength(7);
      state.afterTasks = [];
    });

    it("answers 503 when the rows can't be saved", async () => {
      const save = vi
        .spyOn(prisma.mailWork, "createMany")
        .mockRejectedValue(new Error("Database unavailable"));
      const response = await outlookWebhook([["mailwork-a", "o1"]]);
      save.mockRestore();
      expect(response.status).toBe(503);
      expect(state.afterTasks).toEqual([]);
    });

    it("removes the row of a finished message and of one that is not for processing", async () => {
      messages.draft = { labelIds: ["DRAFT"] };
      await prisma.rule.deleteMany({ where: { emailAccountId: "mailwork-b" } });
      await outlookWebhook([
        ["mailwork-a", "o1"],
        ["mailwork-a", "draft"],
        ["mailwork-b", "o2"],
      ]);
      expect(await openRows()).toHaveLength(3);
      await runAfterTasks();
      expect(ranMessages()).toEqual(["o1"]);
      expect(await openRows()).toEqual([]);
      for (const secret of SECRETS) {
        expect(logged.join("\n")).not.toContain(secret);
      }
    });

    it("leaves a draft alone in the worker too", async () => {
      messages.draft = { labelIds: ["DRAFT"] };
      await saveMailWork([row("draft")], 0);
      await run();
      expect(runRules).not.toHaveBeenCalled();
      expect(await openRows()).toEqual([]);
    });

    it("tries a failed message again after a minute", async () => {
      failing.set("o1", new Error("AI unavailable"));
      await outlookWebhook([["mailwork-a", "o1"]]);
      await runAfterTasks();
      const [saved] = await openRows();
      expect(saved).toMatchObject({ tries: 0, lastErrorName: "Error" });
      expect(Number(saved.nextTryAt)).toBeLessThanOrEqual(Date.now() + MINUTE);

      failing.clear();
      await run(new Date(Date.now() + 2 * MINUTE));
      expect(ranMessages()).toEqual(["o1", "o1"]);
      expect(await openRows()).toEqual([]);
    });

    it("a 429 in the webhook makes the rows of the mailbox wait", async () => {
      const retryAt = new Date(Date.now() + HOUR);
      failing.set(
        "o1",
        new ProviderRateLimitModeError({ provider: "microsoft", retryAt }),
      );
      await outlookWebhook([
        ["mailwork-a", "o1"],
        ["mailwork-b", "o2"],
      ]);
      await runAfterTasks();
      const [saved, ...others] = await openRows();
      expect(others).toEqual([]);
      expect(saved).toMatchObject({ messageId: "o1", tries: 0 });
      expect(Math.abs(Number(saved.nextTryAt) - Number(retryAt))).toBeLessThan(
        2000,
      );
    });

    it("two workers and the webhook at once run the message once", async () => {
      await outlookWebhook([["mailwork-a", "o1"]]);
      vi.mocked(runRules).mockImplementation(async () => {
        await new Promise((resolve) => setTimeout(resolve, 200));
        return [];
      });
      const later = new Date(Date.now() + 7 * MINUTE);
      await Promise.all([run(later), run(later), runAfterTasks()]);
      expect(runRules).toHaveBeenCalledTimes(1);

      await run(new Date(later.getTime() + 10 * MINUTE));
      expect(runRules).toHaveBeenCalledTimes(1);
      expect(await openRows()).toEqual([]);
    });
  });

  describe("Gmail", () => {
    it("moves on past the one of three messages that fails, and the worker finishes it", async () => {
      failing.set("g2", new Error("AI unavailable"));
      await gmailWebhook(["g1", "g2", "g3"]);
      expect(await position()).toBe("1003");
      const [saved, ...others] = await openRows();
      expect(others).toEqual([]);
      expect(saved).toMatchObject({ ...row("g2"), lastErrorName: "Error" });
      expect(Number(saved.nextTryAt) - Number(saved.createdAt)).toBe(MINUTE);

      failing.clear();
      vi.mocked(runRules).mockClear();
      await run(new Date(Date.now() + 2 * MINUTE));
      expect(ranMessages()).toEqual(["g2"]);
      expect(await openRows()).toEqual([]);
    });

    it("keeps the position when the row can't be written", async () => {
      failing.set("g2", new Error("AI unavailable"));
      const save = vi
        .spyOn(prisma.mailWork, "createMany")
        .mockRejectedValue(new Error("Database unavailable"));
      await gmailWebhook(["g1", "g2", "g3"]);
      save.mockRestore();
      expect(await position()).toBe("1001");
      expect(ranMessages()).toEqual(["g1", "g2"]);

      failing.clear();
      await gmailWebhook(["g2", "g3"], 1002);
      expect(await position()).toBe("1003");
      expect(ranMessages()).toEqual(["g1", "g2", "g2", "g3"]);
    });

    it("saves a message whose lock is held by a stopped server; it runs once", async () => {
      state.redis.set(
        "processing-message:mailwork-a@example.invalid:g1",
        "held",
      );
      await gmailWebhook(["g1"]);
      expect(await position()).toBe("1001");
      const [saved] = await openRows();
      expect(Number(saved.nextTryAt) - Number(saved.createdAt)).toBe(
        LOCK_HELD_WAIT_MS,
      );

      state.redis.clear();
      const later = new Date(Date.now() + 7 * MINUTE);
      await run(later);
      await run(later);
      expect(ranMessages()).toEqual(["g1"]);
      expect(await openRows()).toEqual([]);
    });

    it("saves nothing for a message that was finished a moment ago", async () => {
      await gmailWebhook(["g1"]);
      await prisma.emailAccount.update({
        where: { id: "mailwork-a" },
        data: { lastSyncedHistoryId: "1000" },
      });
      await gmailWebhook(["g1"]);
      expect(ranMessages()).toEqual(["g1"]);
      expect(await openRows()).toEqual([]);
    });
  });
});

function outlookWebhook(notifications: [box: string, messageId: string][]) {
  return POST(
    new NextRequest("http://localhost/api/outlook/webhook", {
      method: "POST",
      body: JSON.stringify({
        value: notifications.map(([box, id]) => ({
          subscriptionId: `sub-${box}`,
          clientState: "made-up-state",
          changeType: "created",
          resourceData: { id },
        })),
      }),
    }),
    { params: Promise.resolve({}) },
  );
}

async function runAfterTasks() {
  while (state.afterTasks.length > 0) await state.afterTasks.shift()?.();
}

async function gmailWebhook(messageIds: string[], firstHistoryId = 1001) {
  vi.mocked(getHistory).mockResolvedValue({
    history: messageIds.map((id, i) => ({
      id: String(firstHistoryId + i),
      messagesAdded: [
        { message: { id, threadId: `thread-${id}`, labelIds: ["INBOX"] } },
      ],
    })),
  });
  await processHistoryForUser(
    {
      emailAddress: "mailwork-a@example.invalid",
      historyId: firstHistoryId + messageIds.length - 1,
    },
    {},
    createScopedLogger("test"),
  );
}

async function position() {
  const account = await prisma.emailAccount.findUniqueOrThrow({
    where: { id: "mailwork-a" },
  });
  return account.lastSyncedHistoryId;
}

const ours = { emailAccountId: { in: boxes } };

function row(messageId: string, emailAccountId = "mailwork-a") {
  return { emailAccountId, messageId, threadId: `thread-${messageId}` };
}

function run(now = new Date()) {
  return runMailWork(createRunClock(now, undefined, 200_000));
}

function openRows() {
  return prisma.mailWork.findMany({
    where: { ...ours, givenUpAt: null },
    orderBy: [{ nextTryAt: "asc" }, { messageId: "asc" }],
  });
}

function ranMessages() {
  return vi.mocked(runRules).mock.calls.map(([{ message }]) => message.id);
}

async function countStatements(work: () => Promise<unknown>) {
  const query = vi.spyOn(Client.prototype, "query");
  try {
    await work();
    return query.mock.calls.length;
  } finally {
    query.mockRestore();
  }
}

function seedRuleRun(
  emailAccountId: string,
  messageId: string,
  status: "APPLIED" | "APPLYING",
) {
  return prisma.executedRule.create({
    data: {
      emailAccountId,
      messageId,
      threadId: `thread-${messageId}`,
      status,
      automated: true,
    },
  });
}

async function seedMailbox(id: string, provider = "google") {
  const email = `${id}@example.invalid`;
  await prisma.user.create({ data: { id, email } });
  const account = await prisma.account.create({
    data: {
      userId: id,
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
      email,
      userId: id,
      accountId: account.id,
      lastSyncedHistoryId: "1000",
    },
  });
  await prisma.rule.create({
    data: { name: "Made up", instructions: "Made up", emailAccountId: id },
  });
}

async function cleanup() {
  await prisma.user.deleteMany({ where: { id: { in: boxes } } });
}
