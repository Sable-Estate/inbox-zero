import { beforeEach, describe, expect, it, vi } from "vitest";

const prismaMock = vi.hoisted(() => ({ current: null as unknown }));

vi.mock("@/utils/prisma", () => ({
  get default() {
    return prismaMock.current;
  },
}));
vi.mock("@/utils/redis", () => ({
  redis: { eval: vi.fn().mockRejectedValue(new Error("no redis in tests")) },
}));

import {
  createMemoryChatReadPrisma,
  type MemoryChatReadPrisma,
} from "@/__tests__/helpers/memory-chat-read-prisma";
import {
  createFakeClock,
  createSlackWorldFetch,
  slackTs,
  type SlackWorld,
} from "@/__tests__/helpers/slack-chat-read-world";
import type { Logger } from "@/utils/logger";
import { resetSlackHistoryBudgetMemory } from "./slack-history-budget";
import { syncSlackChatRead } from "./sync";

const MINUTE = 60_000;

function recordingLogger() {
  const lines: unknown[][] = [];
  const record = (...args: unknown[]) => {
    lines.push(args);
  };
  const logger = {
    info: record,
    warn: record,
    error: record,
    trace: record,
    debug: record,
    with: () => logger,
  } as unknown as Logger;
  return { logger, lines };
}

describe("Slack reads: replies budget, lease and logs", () => {
  let db: MemoryChatReadPrisma;
  const clock = createFakeClock(Date.now());

  beforeEach(() => {
    db = createMemoryChatReadPrisma();
    prismaMock.current = db;
    resetSlackHistoryBudgetMemory();
  });

  async function connect() {
    return db.chatReadConnection.create({
      data: {
        provider: "SLACK",
        workspaceId: "T1",
        emailAccountId: "account-1",
        scopes: "channels:history",
        accessToken: "tok",
        providerUserId: "U_OWNER",
        isConnected: true,
      },
    });
  }

  const sync = async (
    slack: ReturnType<typeof createSlackWorldFetch>,
    deps: Record<string, unknown> = {},
    logger: Logger = recordingLogger().logger,
  ) => {
    const connection = await connect();
    return syncSlackChatRead(
      {
        id: connection.id,
        accessToken: "tok",
        workspaceId: "T1",
        providerUserId: "U_OWNER",
        createdAt: connection.createdAt,
      },
      {
        logger,
        now: clock.now,
        sleep: clock.sleep,
        fetchImpl: slack.fetchImpl,
        ...deps,
      },
    );
  };

  function worldWithThreads(count: number): SlackWorld {
    const base = clock.now() - 60 * MINUTE;
    const messages = Array.from({ length: count }, (_, i) => ({
      ts: slackTs(base + i * 1000),
      user: "U_OTHER",
      text: `root ${i}`,
      reply_count: 1,
      latest_reply: slackTs(base + i * 1000 + 500),
    }));
    return {
      conversations: [
        {
          id: "CHAN",
          messages,
          replies: Object.fromEntries(
            messages.map((m, i) => [
              m.ts,
              [
                {
                  ts: slackTs(base + i * 1000 + 500),
                  text: "reply",
                  thread_ts: m.ts,
                },
              ],
            ]),
          ),
        },
      ],
    };
  }

  it("100 threads in one channel never go above 40 replies calls a minute", async () => {
    const slack = createSlackWorldFetch({ tok: worldWithThreads(100) }, clock);
    const result = await sync(slack, { priority: true });

    const replies = slack.calls.filter(
      (call) => call.method === "conversations.replies",
    );
    expect(replies).toHaveLength(100);
    for (const call of replies) {
      const inWindow = replies.filter(
        (other) => other.at > call.at - MINUTE && other.at <= call.at,
      );
      expect(inWindow.length).toBeLessThanOrEqual(40);
    }
    expect(result.stopped).toBeNull();
  });

  it("renews the lease at least every minute, also while it waits out a long rate limit", async () => {
    const world = worldWithThreads(2);
    world.rateLimit = { retryAfterSeconds: 300, until: clock.now() + 300_000 };
    const slack = createSlackWorldFetch({ tok: world }, clock);
    const renewals: number[] = [];

    await sync(slack, {
      keepLease: async () => {
        renewals.push(clock.now());
        return true;
      },
    });

    expect(renewals.length).toBeGreaterThan(5);
    for (let i = 1; i < renewals.length; i++) {
      expect(renewals[i] - renewals[i - 1]).toBeLessThanOrEqual(MINUTE);
    }
  });

  it("a run that lost its lease stops and writes nothing more", async () => {
    const world: SlackWorld = {
      conversations: ["A", "B", "C"].map((id) => ({
        id,
        messages: [
          { ts: slackTs(clock.now() - MINUTE), user: "U", text: "hi" },
        ],
      })),
    };
    const slack = createSlackWorldFetch({ tok: world }, clock);
    let calls = 0;
    let writtenWhenLost = -1;

    const result = await sync(slack, {
      keepLease: async () => {
        calls += 1;
        if (calls <= 5) return true;
        if (writtenWhenLost < 0) {
          writtenWhenLost = db.__store.chatReadMessage.length;
        }
        return false;
      },
    });

    expect(result.stopped).toBe("lease_lost");
    expect(writtenWhenLost).toBeGreaterThanOrEqual(0);
    expect(db.__store.chatReadMessage).toHaveLength(writtenWhenLost);
    expect(db.__store.chatReadConnection[0].lastSyncedAt ?? null).toBeNull();
  });

  it("no log line carries a message text", async () => {
    const world = worldWithThreads(1);
    world.conversations[0].messages[0].text = "SECRET-MESSAGE-TEXT";
    world.rateLimit = { retryAfterSeconds: 5, until: clock.now() + 5000 };
    const slack = createSlackWorldFetch({ tok: world }, clock);
    const { logger, lines } = recordingLogger();

    await sync(slack, {}, logger);

    expect(lines.length).toBeGreaterThan(0);
    expect(JSON.stringify(lines)).not.toContain("SECRET-MESSAGE-TEXT");
  });
});
