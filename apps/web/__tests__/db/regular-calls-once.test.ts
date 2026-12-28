import { NextRequest } from "next/server";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
  vi,
} from "vitest";
import { SystemType } from "@/generated/prisma/enums";
import { getRuleLabel } from "@/utils/rule/consts";

vi.mock("server-only", () => ({}));

const control = vi.hoisted(() => ({
  sendSummary: null as null | (() => Promise<unknown>),
  sendHealth: null as null | (() => Promise<unknown>),
  accountId: "",
  redisDown: false,
  applyLabelFails: false,
  threads: [] as { id: string; messageId: string }[],
  afterFirstThread: null as null | (() => void),
  latestCalls: 0,
  labeled: [] as string[],
  labelsFail: false,
  store: new Map<string, string>(),
}));

// A lock store that refuses a second holder, like Redis SET NX.
vi.mock("@/utils/redis", () => {
  const fail = () => {
    if (control.redisDown) throw new Error("redis down");
  };
  const fake = {
    set: async (key: string, value: string, opts?: { nx?: boolean }) => {
      fail();
      if (opts?.nx && control.store.has(key)) return null;
      control.store.set(key, value);
      return "OK";
    },
    get: async (key: string) => {
      fail();
      return control.store.get(key) ?? null;
    },
    eval: async (_script: string, keys: string[], args: string[]) => {
      fail();
      if (control.store.get(keys[0]) !== args[0]) return 0;
      control.store.delete(keys[0]);
      return 1;
    },
  };
  return {
    redis: new Proxy(fake, {
      get: (target, prop: string) =>
        prop in target ? (target as any)[prop] : async () => null,
    }),
  };
});
vi.mock("@/utils/middleware", async () => {
  const { createScopedLogger } = await import("@/utils/logger");
  const wrap = (handler: any) => (request: any) => {
    request.logger = createScopedLogger("test");
    request.auth = { emailAccountId: control.accountId };
    return handler(request);
  };
  return {
    withError: (_scope: string, handler: any) => wrap(handler),
    withEmailAccount: (_scope: string, handler: any) => wrap(handler),
  };
});
vi.mock("@/utils/sender-stats", () => ({
  getSenderEmailStats: async () => ({ senders: [] }),
}));
vi.mock("@/utils/senders/filters", () => ({
  getEmailFilters: async () => [],
  getNewsletterStatuses: async () => [],
}));
vi.mock("@/utils/senders/enrich", () => ({
  enrichSenderStats: () => ({ senders: [] }),
}));
vi.mock("@/app/api/resend/inbox-health/helpers", async (importOriginal) => ({
  ...((await importOriginal()) as object),
  getInboxHealthEmailData: () => ({
    suggestionCount: 3,
    yearlyEmailsAvoided: 100,
  }),
}));
vi.mock("@/utils/cron", () => ({
  isAuthorizedCronOrInternalRequest: () => true,
  hasCronSecret: () => true,
}));
vi.mock("@inboxzero/transactional-email", () => ({
  sendSummaryEmail: () => control.sendSummary?.(),
  sendInboxHealthEmail: () => control.sendHealth?.(),
}));
vi.mock("@/utils/unsubscribe", () => ({
  createUnsubscribeToken: async () => "token",
}));
vi.mock("@/utils/email/provider", () => ({
  createEmailProvider: async () => ({
    // Only the awaiting-reply label, so each thread is read once per run.
    getLabels: async () => {
      if (control.labelsFail) throw new Error("mailbox failed");
      return [
        {
          id: "awaiting-label",
          name: getRuleLabel(SystemType.AWAITING_REPLY),
        },
      ];
    },
    getThreadsWithQuery: async () => ({
      threads: control.threads.map((thread) => ({
        id: thread.id,
        historyId: undefined,
        messages: [],
      })),
      nextPageToken: undefined,
    }),
    getLatestMessageFromThreadSnapshot: async (thread: { id: string }) => {
      control.latestCalls++;
      if (control.latestCalls === 1) control.afterFirstThread?.();
      const found = control.threads.find((t) => t.id === thread.id)!;
      return {
        id: found.messageId,
        threadId: found.id,
        internalDate: String(Date.now() - 30 * 24 * 3600 * 1000),
        headers: { from: "me@example.com", to: "you@example.com" },
        labelIds: [],
      };
    },
    getMessage: async () => ({}),
  }),
}));
vi.mock("@/utils/follow-up/labels", () => ({
  getOrCreateFollowUpLabel: async () => ({ id: "follow-up-label" }),
  applyFollowUpLabel: async ({ messageId }: { messageId: string }) => {
    if (control.applyLabelFails) throw new Error("label failed");
    control.labeled.push(messageId);
  },
}));
vi.mock("@/utils/follow-up/send-follow-up-notification", () => ({
  getFollowUpNotificationChannels: async () => [],
  sendFollowUpNotification: async () => [],
}));

const RUN_DB_TESTS = process.env.RUN_DB_TESTS;
const email = "regular-calls-once@example.com";

describe.skipIf(!RUN_DB_TESTS)(
  "regular calls run twice at once (real database)",
  { timeout: 30_000 },
  () => {
    let prisma: typeof import("@/utils/prisma").default;
    let emailAccountId: string;
    let summaryPost: typeof import("@/app/api/resend/summary/route").POST;
    let healthPost: typeof import("@/app/api/resend/inbox-health/route").POST;
    let summaryGet: typeof import("@/app/api/resend/summary/route").GET;
    let healthGet: typeof import("@/app/api/resend/inbox-health/route").GET;
    let processAccountFollowUps: typeof import("@/utils/follow-up/process").processAccountFollowUps;
    let logger: import("@/utils/logger").Logger;

    beforeAll(async () => {
      prisma = (await import("@/utils/prisma")).default;
      summaryPost = (await import("@/app/api/resend/summary/route")).POST;
      healthPost = (await import("@/app/api/resend/inbox-health/route")).POST;
      summaryGet = (await import("@/app/api/resend/summary/route")).GET;
      healthGet = (await import("@/app/api/resend/inbox-health/route")).GET;
      ({ processAccountFollowUps } = await import("@/utils/follow-up/process"));
      logger = (await import("@/utils/logger")).createScopedLogger("test");
    });

    afterAll(async () => {
      await prisma.user.deleteMany({ where: { email } });
    });

    beforeEach(async () => {
      control.sendSummary = null;
      control.sendHealth = null;
      control.redisDown = false;
      control.applyLabelFails = false;
      control.threads = [];
      control.afterFirstThread = null;
      control.latestCalls = 0;
      control.labeled = [];
      control.labelsFail = false;
      control.store.clear();

      await prisma.user.deleteMany({ where: { email } });
      const user = await prisma.user.create({ data: { email } });
      const account = await prisma.account.create({
        data: {
          userId: user.id,
          provider: "google",
          providerAccountId: email,
          type: "oauth",
        },
      });
      const emailAccount = await prisma.emailAccount.create({
        data: {
          email,
          userId: user.id,
          accountId: account.id,
          createdAt: new Date("2020-01-01T00:00:00Z"),
          statsEmailFrequency: "WEEKLY",
          followUpAwaitingReplyDays: 1,
          followUpNeedsReplyDays: 1,
        },
      });
      emailAccountId = emailAccount.id;
      control.accountId = emailAccountId;

      const rule = await prisma.rule.create({
        data: {
          name: "Cold email",
          emailAccountId,
          systemType: SystemType.COLD_EMAIL,
        },
      });
      await prisma.executedRule.create({
        data: {
          messageId: "cold-1",
          threadId: "cold-thread",
          automated: true,
          status: "APPLIED",
          ruleId: rule.id,
          emailAccountId,
        },
      });
    });

    afterEach(() => vi.useRealTimers());

    const post = (handler: typeof summaryPost) =>
      handler(
        new NextRequest("http://localhost/api/x", {
          method: "POST",
          body: JSON.stringify({ emailAccountId }),
        }) as never,
        {} as never,
      );

    describe("weekly summary", () => {
      test("two runs at once send one mail", async () => {
        const sent = vi.fn(async () => {
          await new Promise((resolve) => setTimeout(resolve, 150));
        });
        control.sendSummary = sent;
        await Promise.all([post(summaryPost), post(summaryPost)]);
        expect(sent).toHaveBeenCalledTimes(1);
        const row = await prisma.emailAccount.findUnique({
          where: { id: emailAccountId },
        });
        expect(row?.lastSummaryEmailAt).not.toBeNull();
      });

      test("a failed send is not counted as sent, so the retry can send", async () => {
        control.sendSummary = async () => {
          throw new Error("send failed");
        };
        await post(summaryPost);
        const row = await prisma.emailAccount.findUnique({
          where: { id: emailAccountId },
        });
        expect(row?.lastSummaryEmailAt).toBeNull();

        const sent = vi.fn(async () => {});
        control.sendSummary = sent;
        await post(summaryPost);
        expect(sent).toHaveBeenCalledTimes(1);
      });

      test("force still sends right after a send", async () => {
        const sent = vi.fn(async () => {});
        control.sendSummary = sent;
        await post(summaryPost);
        await summaryGet(
          new NextRequest("http://localhost/api/resend/summary") as never,
          {} as never,
        );
        expect(sent).toHaveBeenCalledTimes(2);
      });
    });

    describe("inbox health", () => {
      beforeEach(async () => {
        await prisma.account.updateMany({
          where: { emailAccount: { id: emailAccountId } },
          data: { refresh_token: "made-up" },
        });
      });

      test("two runs at once send one mail", async () => {
        const sent = vi.fn(async () => {
          await new Promise((resolve) => setTimeout(resolve, 150));
        });
        control.sendHealth = sent;
        await Promise.all([post(healthPost), post(healthPost)]);
        expect(sent).toHaveBeenCalledTimes(1);
      });

      test("a failed send is not counted as sent, so the retry can send", async () => {
        control.sendHealth = async () => {
          throw new Error("send failed");
        };
        await post(healthPost);
        const row = await prisma.emailAccount.findUnique({
          where: { id: emailAccountId },
        });
        expect(row?.lastInboxHealthEmailAt).toBeNull();

        const sent = vi.fn(async () => {});
        control.sendHealth = sent;
        await post(healthPost);
        expect(sent).toHaveBeenCalledTimes(1);
      });

      test("force still sends right after a send", async () => {
        const sent = vi.fn(async () => {});
        control.sendHealth = sent;
        await post(healthPost);
        await healthGet(
          new NextRequest("http://localhost/api/resend/inbox-health") as never,
          {} as never,
        );
        expect(sent).toHaveBeenCalledTimes(2);
      });
    });

    describe("follow-up reminders", () => {
      const load = async () =>
        prisma.emailAccount.findUniqueOrThrow({
          where: { id: emailAccountId },
          select: {
            ...(await import("@/utils/llms/types")).emailAccountWithAiSelect,
            followUpAwaitingReplyDays: true,
            followUpNeedsReplyDays: true,
            followUpAutoDraftEnabled: true,
          },
        });

      test("two runs at once send one reminder", async () => {
        const account = await load();
        control.threads = [{ id: "t1", messageId: "m1" }];
        await Promise.all([
          processAccountFollowUps({ emailAccount: account, logger }),
          processAccountFollowUps({ emailAccount: account, logger }),
        ]);
        expect(control.labeled).toEqual(["m1"]);
        expect(
          await prisma.threadTracker.count({ where: { emailAccountId } }),
        ).toBe(1);
      });

      test("the user's scan beside the hourly run gets the already-running error", async () => {
        const account = await load();
        control.threads = [{ id: "t1", messageId: "m1" }];
        let userScan: Promise<unknown> | undefined;
        control.afterFirstThread = () => {
          userScan = processAccountFollowUps({
            emailAccount: account,
            logger,
            whenRunning: "throw",
          }).catch((error: Error) => error);
        };
        await processAccountFollowUps({ emailAccount: account, logger });
        expect(String(await userScan)).toContain("A scan is already running");
        expect(control.labeled).toEqual(["m1"]);
      });

      test("a held lock: the user's scan gets the already-running error", async () => {
        const account = await load();
        control.threads = [{ id: "t1", messageId: "m1" }];
        control.store.set(`follow-up-reminders:running:${emailAccountId}`, "x");
        await expect(
          processAccountFollowUps({
            emailAccount: account,
            logger,
            whenRunning: "throw",
          }),
        ).rejects.toThrow("A scan is already running");
        // A scheduled run skips quietly and sends nothing.
        await processAccountFollowUps({ emailAccount: account, logger });
        expect(control.latestCalls).toBe(0);
      });

      test("Redis down fails the run and no reminder is made", async () => {
        const account = await load();
        control.threads = [{ id: "t1", messageId: "m1" }];
        control.redisDown = true;
        await expect(
          processAccountFollowUps({ emailAccount: account, logger }),
        ).rejects.toThrow("redis down");
        expect(control.latestCalls).toBe(0);
        expect(await prisma.threadTracker.count()).toBe(0);
      });

      test("the lock is freed after the run, also after a failure", async () => {
        const account = await load();
        await processAccountFollowUps({ emailAccount: account, logger });
        expect(control.store.size).toBe(0);

        control.labelsFail = true;
        await expect(
          processAccountFollowUps({ emailAccount: account, logger }),
        ).rejects.toThrow("mailbox failed");
        expect(control.store.size).toBe(0);
      });

      test("a failed label is tried again at the next run", async () => {
        const account = await load();
        control.threads = [{ id: "t1", messageId: "m1" }];
        control.applyLabelFails = true;
        await processAccountFollowUps({ emailAccount: account, logger });
        const callsAfterFirst = control.latestCalls;
        control.applyLabelFails = false;
        await processAccountFollowUps({ emailAccount: account, logger });
        expect(control.latestCalls).toBeGreaterThan(callsAfterFirst);
        expect(control.labeled).toEqual(["m1"]);
      });

      test("a newer message in the thread gets its own reminder", async () => {
        const account = await load();
        control.threads = [{ id: "t1", messageId: "m1" }];
        await processAccountFollowUps({ emailAccount: account, logger });
        control.threads = [{ id: "t1", messageId: "m2" }];
        await processAccountFollowUps({ emailAccount: account, logger });
        expect(control.labeled).toEqual(["m1", "m2"]);
        const trackers = await prisma.threadTracker.findMany({
          where: { emailAccountId, threadId: "t1" },
        });
        // The open tracker moves on to the newer message.
        expect(trackers.map((t) => t.messageId)).toEqual(["m2"]);
      });

      test("starts no new thread after 800 seconds", async () => {
        const account = await load();
        control.threads = [
          { id: "t1", messageId: "m1" },
          { id: "t2", messageId: "m2" },
        ];
        vi.useFakeTimers({ toFake: ["Date"] });
        control.afterFirstThread = () => {
          vi.setSystemTime(Date.now() + 801_000);
        };
        await processAccountFollowUps({ emailAccount: account, logger });
        expect(control.latestCalls).toBe(1);
        expect(control.store.size).toBe(0);
      });
    });
  },
);
