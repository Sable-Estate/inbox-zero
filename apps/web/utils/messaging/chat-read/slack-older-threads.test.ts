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

import { createTestLogger } from "@/__tests__/helpers";
import {
  createMemoryChatReadPrisma,
  type MemoryChatReadPrisma,
} from "@/__tests__/helpers/memory-chat-read-prisma";
import {
  createFakeClock,
  createSlackWorldFetch,
  slackTs,
  type SlackWorld,
  type WorldMessage,
} from "@/__tests__/helpers/slack-chat-read-world";
import { resetSlackHistoryBudgetMemory } from "./slack-history-budget";
import { syncSlackChatRead } from "./sync";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const logger = createTestLogger();

describe("Slack reads keep older threads current", () => {
  let db: MemoryChatReadPrisma;
  const clock = createFakeClock(Date.now());

  let connectionPromise: ReturnType<typeof connect>;

  beforeEach(() => {
    db = createMemoryChatReadPrisma();
    prismaMock.current = db;
    resetSlackHistoryBudgetMemory();
    connectionPromise = connect();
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

  async function read(world: SlackWorld) {
    const connection = await connectionPromise;
    const slack = createSlackWorldFetch({ tok: world }, clock);
    await syncSlackChatRead(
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
      },
    );
    clock.advance(20 * MINUTE);
    return slack;
  }

  const repliesCalls = (slack: Awaited<ReturnType<typeof read>>) =>
    slack.calls.filter((call) => call.method === "conversations.replies");

  const storedTexts = () =>
    db.__store.chatReadMessage.map((message) => message.text).sort();

  function threadWorld(rootAge: number) {
    const root: WorldMessage = {
      ts: slackTs(clock.now() - rootAge),
      user: "U_X",
      text: "root",
    };
    root.thread_ts = root.ts;
    const world: SlackWorld = {
      conversations: [{ id: "C1", messages: [root], replies: {} }],
    };
    const addReply = (text: string, ts: string) => {
      const reply = { ts, user: "U_X", text, thread_ts: root.ts };
      world.conversations[0].replies = {
        ...world.conversations[0].replies,
        [root.ts]: [
          ...(world.conversations[0].replies?.[root.ts] ?? []),
          reply,
        ],
      };
      root.reply_count = world.conversations[0].replies[root.ts].length;
      root.latest_reply = ts;
      return reply;
    };
    return { world, root, addReply };
  }

  it("asks for the last 30 days at every read", async () => {
    const { world } = threadWorld(3 * DAY);
    await read(world);
    const startedAt = clock.now() - 20 * MINUTE;
    const second = await read(world);
    expect(Number(second.historyCalls()[0].oldest)).toBe(
      Math.floor((startedAt + 20 * MINUTE - 30 * DAY) / 1000),
    );
  });

  it("stores a reply of 5 minutes ago in a thread begun 3 days ago", async () => {
    const { world, addReply } = threadWorld(3 * DAY);
    await read(world);
    expect(storedTexts()).toEqual(["root"]);

    addReply("fresh reply", slackTs(clock.now() - 5 * MINUTE));
    const second = await read(world);
    expect(repliesCalls(second)).toHaveLength(1);
    expect(storedTexts()).toEqual(["fresh reply", "root"]);
  });

  it("removes the last reply of an older thread at the next read, also the only one", async () => {
    const { world, root, addReply } = threadWorld(3 * DAY);
    await read(world);
    addReply("only reply", slackTs(clock.now() - 5 * MINUTE));
    await read(world);
    expect(storedTexts()).toContain("only reply");

    // Slack no longer reports a reply count or a latest reply for the thread.
    root.reply_count = undefined;
    root.latest_reply = undefined;
    world.conversations[0].replies = {};
    const third = await read(world);
    expect(repliesCalls(third)).toHaveLength(1);
    expect(storedTexts()).toEqual(["root"]);
  });

  it("removes the newest of several replies when Slack counts one fewer", async () => {
    const { world, root, addReply } = threadWorld(3 * DAY);
    addReply("first", slackTs(clock.now() - 2 * DAY));
    addReply("second", slackTs(clock.now() - 2 * DAY + MINUTE));
    await read(world);
    expect(storedTexts()).toEqual(["first", "root", "second"]);

    world.conversations[0].replies = {
      [root.ts]: world.conversations[0].replies?.[root.ts].slice(0, 1) ?? [],
    };
    root.reply_count = 1;
    root.latest_reply = slackTs(clock.now() - 2 * DAY);
    await read(world);
    expect(storedTexts()).toEqual(["first", "root"]);
  });

  it("does not read a thread again when nothing changed", async () => {
    const { world, addReply } = threadWorld(3 * DAY);
    addReply("old reply", slackTs(clock.now() - 2 * DAY));
    await read(world);
    const quiet = await read(world);
    expect(repliesCalls(quiet)).toHaveLength(0);
    const quieter = await read(world);
    expect(repliesCalls(quieter)).toHaveLength(0);
  });

  it("does not read a thread in every run when one of its messages is never stored", async () => {
    const { world, root, addReply } = threadWorld(3 * DAY);
    addReply("first", slackTs(clock.now() - 2 * DAY));
    addReply("second", slackTs(clock.now() - 2 * DAY + MINUTE));
    // Slack counts a third reply that conversations.replies never returns.
    root.reply_count = 3;
    await read(world);
    expect(storedTexts()).toEqual(["first", "root", "second"]);
    const next = await read(world);
    expect(repliesCalls(next)).toHaveLength(0);
  });

  it("follows a first message edited, and one removed, 10 days ago", async () => {
    const edited: WorldMessage = {
      ts: slackTs(clock.now() - 10 * DAY),
      user: "U_X",
      text: "before",
    };
    const removed: WorldMessage = {
      ts: slackTs(clock.now() - 10 * DAY + MINUTE),
      user: "U_X",
      text: "to remove",
    };
    const world: SlackWorld = {
      conversations: [{ id: "C1", messages: [edited, removed] }],
    };
    await read(world);
    expect(storedTexts()).toEqual(["before", "to remove"]);

    edited.text = "after";
    world.conversations[0].messages = [edited];
    // A conversation without a message in 7 days is read once a day.
    clock.advance(DAY);
    await read(world);
    expect(storedTexts()).toEqual(["after"]);
  });
});
