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
import {
  requestMailCheck,
  requestMailCheckAfterWatchEnded,
} from "@/utils/mail-work/request";
import {
  LOCK_HELD_WAIT_MS,
  MAIL_CHECK_ROW_ID,
  saveMailWork,
} from "@/utils/mail-work/store";
import prisma from "@/utils/prisma";
import { redis } from "@/utils/redis";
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
// What the inbox holds, newest first, and what a listing of it does.
let inbox: { id: string; threadId?: string; receivedAt: Date }[];
let listInbox: (page: number) => void;
let pageSize: number;

vi.setConfig({ testTimeout: 60_000 });

describe.skipIf(!process.env.RUN_DB_TESTS)("Mail work", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    state.afterTasks = [];
    state.redis.clear();
    messages = {};
    failing = new Map();
    logged = [];
    inbox = [];
    listInbox = () => {};
    pageSize = 500;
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
        getMessageIdsInFolder: vi.fn(
          async ({ folder, after, pageToken = "0" }) => {
            if (folder === "sent") return { messages: [] };
            const page = Number(pageToken);
            listInbox(page);
            const found = inbox.filter((m) => m.receivedAt >= after);
            const end = (page + 1) * pageSize;
            return {
              messages: found
                .slice(page * pageSize, end)
                .map(({ id, threadId = `thread-${id}` }) => ({ id, threadId })),
              nextPageToken: end < found.length ? String(page + 1) : undefined,
            };
          },
        ),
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

  describe("a mail check", () => {
    beforeEach(() => {
      received("n1", 1);
      received("n2", 2);
      received("n3", 3);
    });

    it("runs the three mails that a position that is too old hides, once each", async () => {
      await gmailWebhookWithoutHistory();
      expect(await position()).toBe("2000");
      expect(await request()).not.toBeNull();

      await run();
      await run();
      expect(ranMessages().sort()).toEqual(["n1", "n2", "n3"]);
      expect(await request()).toBeNull();
      expect(await prisma.mailWork.count({ where: ours })).toBe(0);
    });

    it("runs mail behind a gap over the cap", async () => {
      vi.mocked(getHistory).mockResolvedValue({ history: [] });
      await gmailNotice(50_000);
      expect(await position()).toBe("50000");
      await run();
      expect(ranMessages().sort()).toEqual(["n1", "n2", "n3"]);
    });

    it("keeps the position when the request can't be saved", async () => {
      const save = vi
        .spyOn(prisma, "$transaction")
        .mockRejectedValue(new Error("Database unavailable"));
      await gmailWebhookWithoutHistory();
      vi.mocked(getHistory).mockResolvedValue({ history: [] });
      await gmailNotice(50_000);
      save.mockRestore();
      expect(await position()).toBe("1000");
      expect(await request()).toBeNull();
    });

    it("looks from the end of a lapsed watch, and not at all after a first link", async () => {
      received("before", 6);
      const endedAt = hoursAgo(5);
      await requestMailCheckAfterWatchEnded({
        emailAccountId: "mailwork-a",
        endedAt,
        hadWatch: true,
      });
      expect(await request()).toEqual(endedAt);
      await run();
      expect(ranMessages().sort()).toEqual(["n1", "n2", "n3"]);

      await requestMailCheckAfterWatchEnded({
        emailAccountId: "mailwork-b",
        endedAt: null,
        hadWatch: false,
      });
      expect(await request("mailwork-b")).toBeNull();
      // Unwatching leaves no date, but a rule run proves an earlier watch.
      await seedRuleRun("mailwork-b", "earlier", "APPLIED");
      await requestMailCheckAfterWatchEnded({
        emailAccountId: "mailwork-b",
        endedAt: null,
        hadWatch: false,
      });
      const from = Number(await request("mailwork-b"));
      expect(Math.abs(from - Number(hoursAgo(24)))).toBeLessThan(MINUTE);
    });

    it("keeps the earlier of two dates, but none before the mailbox was added", async () => {
      await ask(3);
      const first = await request();
      await ask(1);
      expect(await request()).toEqual(first);

      const createdAt = hoursAgo(2);
      await prisma.emailAccount.update({
        where: { id: "mailwork-b" },
        data: { createdAt },
      });
      await requestMailCheck({
        emailAccountId: "mailwork-b",
        from: hoursAgo(24),
      });
      expect(await request("mailwork-b")).toEqual(createdAt);
    });

    it("runs a message that only the statistics know", async () => {
      await prisma.emailMessage.create({
        data: {
          emailAccountId: "mailwork-a",
          messageId: "n1",
          threadId: "thread-n1",
          date: new Date(),
          from: "sender@example.invalid",
          fromDomain: "example.invalid",
          to: "user@example.invalid",
          read: false,
          sent: false,
          draft: false,
          inbox: true,
        },
      });
      await ask(24);
      await run();
      expect(ranMessages()).toContain("n1");
    });

    it("leaves alone what is done, has a rule run or has a row", async () => {
      state.redis.set("message-done:mailwork-a@example.invalid:n1", "1");
      await seedRuleRun("mailwork-a", "n2", "APPLIED");
      await prisma.mailWork.create({
        data: {
          ...row("n3"),
          nextTryAt: new Date(Date.now() - DAY),
          givenUpAt: new Date(),
        },
      });
      await ask(24);
      await run();
      expect(runRules).not.toHaveBeenCalled();
      expect(await openRows()).toEqual([]);
      expect(await request()).toBeNull();
    });

    it("gives mail older than a day no row", async () => {
      inbox = [];
      received("old", 25);
      await ask(72);
      const statements = vi.spyOn(prisma.mailWork, "createMany");
      await run();
      expect(statements).not.toHaveBeenCalled();
      statements.mockRestore();
      expect(await request()).toBeNull();
    });

    it("doesn't lose a request that comes in while it runs", async () => {
      await ask(24);
      const from = await request();
      let asked: Promise<unknown> | undefined;
      listInbox = () => {
        asked ??= ask(1);
      };
      const checking = run();
      await vi.waitFor(() => expect(asked).toBeDefined());
      await asked;
      await checking;
      expect(await request()).toEqual(from);

      received("n4", 0);
      await run(new Date(Date.now() + MINUTE));
      expect(ranMessages().sort()).toEqual(["n1", "n2", "n3", "n4"]);
      expect(await request()).toBeNull();
    });

    it("starts again after a stop on page 3 and doubles nothing", async () => {
      pageSize = 1;
      listInbox = (page) => {
        if (page === 2) throw new Error("Server stopped");
      };
      await ask(24);
      const now = new Date();
      await run(now);
      expect(ranMessages()).toEqual([]);
      expect((await messageRows()).map((r) => r.messageId).sort()).toEqual([
        "n1",
        "n2",
      ]);

      listInbox = () => {};
      await run(new Date(now.getTime() + 6 * MINUTE));
      await run(new Date(now.getTime() + 7 * MINUTE));
      expect(ranMessages().sort()).toEqual(["n1", "n2", "n3"]);
      expect(await request()).toBeNull();
    });

    it("stops when its time is used and goes on after 5 minutes", async () => {
      pageSize = 1;
      let elapsed = 0;
      listInbox = () => {
        elapsed = 200_000;
      };
      await ask(24);
      const start = new Date();
      await runMailWork(createRunClock(start, () => elapsed, 200_000));
      expect(runRules).not.toHaveBeenCalled();
      expect(await waitOf(new Date(start.getTime() + elapsed))).toBe(5);
    });

    it("tries again after 5 minutes, then each hour, and warns once after a day", async () => {
      listInbox = () => {
        throw new Error("Provider unavailable");
      };
      await ask(24);
      const start = new Date();
      let now = start;
      const waits: number[] = [];
      while (await request()) {
        await run(now);
        if (!(await request())) break;
        const wait = await waitOf(now);
        waits.push(wait);
        // The clock of the run moved a little too.
        now = new Date(now.getTime() + wait * MINUTE + 1000);
      }
      expect(waits[0]).toBe(5);
      expect(new Set(waits.slice(1))).toEqual(new Set([60]));
      expect(now.getTime() - start.getTime()).toBeGreaterThanOrEqual(DAY);
      expect(now.getTime() - start.getTime()).toBeLessThan(DAY + HOUR);
      expect(
        logged.filter((l) => l.includes("Mail check given up")),
      ).toHaveLength(1);
      expect(await openRows()).toEqual([]);
    });

    it("a listing that fails doesn't hold up the messages of the mailbox", async () => {
      listInbox = () => {
        throw new Error("Provider unavailable");
      };
      await saveMailWork([row("m1")], 0);
      await ask(24);
      await run();
      expect(ranMessages()).toEqual(["m1"]);
    });

    it("a 429 waits as the provider says", async () => {
      const retryAt = new Date(Date.now() + 20 * MINUTE);
      listInbox = () => {
        throw new ProviderRateLimitModeError({ provider: "google", retryAt });
      };
      await ask(24);
      const now = new Date();
      await run(now);
      expect(await waitOf(now)).toBe(20);

      listInbox = () => {};
      await run(new Date(now.getTime() + 21 * MINUTE));
      expect(ranMessages().sort()).toEqual(["n1", "n2", "n3"]);
    });

    it("is cleared for a mailbox without rules", async () => {
      await prisma.rule.deleteMany({ where: { emailAccountId: "mailwork-a" } });
      await ask(24);
      await run();
      expect(await request()).toBeNull();
      expect(await prisma.mailWork.count({ where: ours })).toBe(0);
      expect(createEmailProvider).not.toHaveBeenCalled();
    });

    it("without Redis, rules that ran don't run again", async () => {
      await seedRuleRun("mailwork-a", "n1", "APPLIED");
      vi.mocked(redis.get).mockRejectedValue(new Error("Redis unavailable"));
      await ask(24);
      await run();
      vi.mocked(redis.get).mockImplementation(
        async (key: string) => state.redis.get(key) ?? null,
      );
      await ask(24);
      await run(new Date(Date.now() + HOUR));
      expect(ranMessages().sort()).toEqual(["n2", "n3"]);
    });

    it("two runs at once look through a mailbox once", async () => {
      await ask(24);
      let listings = 0;
      listInbox = () => {
        listings++;
      };
      await Promise.all([run(), run()]);
      expect(listings).toBe(1);
      expect(ranMessages().sort()).toEqual(["n1", "n2", "n3"]);
    });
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

    it.each([
      "missed",
      "subscriptionRemoved",
    ])("after %s, handles two unseen mails of one thread", async (lifecycleEvent) => {
      received("t1", 1, "one-thread");
      received("t2", 2, "one-thread");
      const response = await outlookNotices([
        {
          subscriptionId: "sub-mailwork-a",
          clientState: "made-up-state",
          lifecycleEvent,
        },
      ]);
      expect(response.status).toBe(200);
      // The request is saved before the answer.
      state.afterTasks = [];

      await run();
      expect(ranMessages().sort()).toEqual(["t1", "t2"]);
      expect(await request()).toBeNull();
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
  return outlookNotices(
    notifications.map(([box, id]) => ({
      subscriptionId: `sub-${box}`,
      clientState: "made-up-state",
      changeType: "created",
      resourceData: { id },
    })),
  );
}

function outlookNotices(value: Record<string, unknown>[]) {
  return POST(
    new NextRequest("http://localhost/api/outlook/webhook", {
      method: "POST",
      body: JSON.stringify({ value }),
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
  await gmailNotice(firstHistoryId + messageIds.length - 1);
}

async function gmailWebhookWithoutHistory() {
  vi.mocked(getHistory).mockRejectedValue(
    Object.assign(new Error("Requested entity was not found."), {
      status: 404,
    }),
  );
  await gmailNotice(2000);
}

async function gmailNotice(historyId: number) {
  await processHistoryForUser(
    { emailAddress: "mailwork-a@example.invalid", historyId },
    {},
    createScopedLogger("test"),
  );
}

function hoursAgo(hours: number) {
  return new Date(Date.now() - hours * HOUR);
}

function received(id: string, hours: number, threadId?: string) {
  const receivedAt = hoursAgo(hours);
  inbox.push({ id, threadId, receivedAt });
  messages[id] = {
    internalDate: String(receivedAt.getTime()),
    ...(threadId && { threadId }),
  };
}

function ask(hours: number) {
  return requestMailCheck({
    emailAccountId: "mailwork-a",
    from: hoursAgo(hours),
  });
}

async function request(id = "mailwork-a") {
  const account = await prisma.emailAccount.findUniqueOrThrow({
    where: { id },
  });
  return account.mailCheckFrom;
}

/** Minutes until the check is due again. */
async function waitOf(now: Date) {
  const account = await prisma.emailAccount.findUniqueOrThrow({
    where: { id: "mailwork-a" },
  });
  return Math.round(
    (Number(account.mailCheckNextTryAt) - now.getTime()) / MINUTE,
  );
}

async function messageRows() {
  const rows = await openRows();
  return rows.filter((r) => r.messageId !== MAIL_CHECK_ROW_ID);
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
      createdAt: new Date(Date.now() - 30 * DAY),
    },
  });
  await prisma.rule.create({
    data: { name: "Made up", instructions: "Made up", emailAccountId: id },
  });
}

async function cleanup() {
  await prisma.user.deleteMany({ where: { id: { in: boxes } } });
}
