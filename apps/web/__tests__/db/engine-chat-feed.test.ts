import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

const settings = vi.hoisted(() => ({
  ENGINE_URL: "http://engine.invalid" as string | undefined,
  ENGINE_SERVICE_KEY: "made-up-service-key" as string | undefined,
  ENGINE_CLAIM_KEY: "made-up-claim-key-of-32-characters!!" as
    | string
    | undefined,
  ENGINE_SLACK_WORKSPACES: "workspace-a, workspace-b" as string | undefined,
}));
vi.mock("@/env", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/env")>();
  const env = new Proxy(original.env, {
    get: (target, key) =>
      key in settings
        ? settings[key as keyof typeof settings]
        : Reflect.get(target, key),
  });
  return { ...original, env };
});
vi.mock("@/utils/user/release-mailbox", () => ({
  releaseTeamsSubscription: vi.fn().mockResolvedValue(undefined),
}));

import prisma from "@/utils/prisma";
import { FakeEngine } from "@/__tests__/helpers/engine-fake";
import { createTestLogger } from "@/__tests__/helpers";
import { runEngineSync } from "@/utils/engine/run";
import { createRunClock } from "@/utils/engine/run-clock";
import { searchEngine } from "@/utils/engine/search";
import { chatDifferencesQuery } from "@/utils/engine/store-feeds/chats";
import { fileDifferencesQuery } from "@/utils/engine/store-feeds/files";
import { runStoreFeeds } from "@/utils/engine/store-feeds/run";
import "@/utils/engine/store-feeds/register";
import {
  purgeExpiredChatMessages,
  upsertChatReadConnection,
} from "@/utils/messaging/chat-read/store";
import type { EngineItem } from "@/utils/engine/types";

const users = ["chat-feed-a", "chat-feed-b"];
const DAY = 86_400_000;
let engine: FakeEngine;
let accepted: EngineItem[];
let logged: string[];
let clock: Date;

vi.setConfig({ testTimeout: 120_000 });

describe.skipIf(!process.env.RUN_DB_TESTS)("Engine chat feed", () => {
  beforeEach(async () => {
    await cleanup();
    settings.ENGINE_URL = "http://engine.invalid";
    settings.ENGINE_SERVICE_KEY = "made-up-service-key";
    settings.ENGINE_CLAIM_KEY = "made-up-claim-key-of-32-characters!!";
    settings.ENGINE_SLACK_WORKSPACES = "workspace-a, workspace-b";
    engine = new FakeEngine();
    accepted = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      const response = await engine.fetch(url, init);
      if (url.endsWith("/v1/ingest") && response.ok) {
        const { repeated } = await response.clone().json();
        if (!repeated) accepted.push(...JSON.parse(String(init.body)).items);
      }
      return response;
    });
    logged = [];
    for (const level of ["log", "error", "warn", "info"] as const) {
      vi.spyOn(console, level).mockImplementation((...args) => {
        logged.push(args.join(" "));
      });
    }
    clock = new Date("2026-12-25T10:00:00Z");
    for (const id of users) await seedUser(id);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });
  afterAll(cleanup);

  it("two people in one channel: each finds only their own through searchEngine; unlinking one keeps the other", async () => {
    await chat("chat-a", "chat-feed-a", "SLACK", "workspace-a", "user-a");
    await chat("chat-b", "chat-feed-b", "SLACK", "workspace-a", "user-b");
    await conversation("chat-a", "shared", "shared channel");
    await conversation("chat-b", "shared", "shared channel");
    await message(
      "chat-a",
      "shared",
      "message-a",
      "Alpha Sender",
      "alpha topic",
    );
    await message("chat-b", "shared", "message-b", "Beta Sender", "beta topic");
    await step();
    expect(accepted.map((i) => i.item_id)).toContain("message-a");

    const a = await searchEngine("chat-feed-a", { query: "alpha" });
    const b = await searchEngine("chat-feed-b", { query: "beta" });
    expect(a.items.map((i) => i.item_id)).toEqual(["message-a"]);
    expect(b.items.map((i) => i.item_id)).toEqual(["message-b"]);
    expect(a.items[0]).toMatchObject({
      container: { channel: "shared" },
      people: [{ handle: "sender-chat-a", name: "Alpha Sender", role: "from" }],
    });

    await prisma.chatReadConnection.delete({ where: { id: "chat-a" } });
    await step(DAY);
    expect(
      (await searchEngine("chat-feed-a", { query: "alpha" })).items,
    ).toEqual([]);
    expect(
      (await searchEngine("chat-feed-b", { query: "beta" })).items,
    ).toHaveLength(1);
  });

  it("a deleted message and a left conversation go", async () => {
    await chat("chat-a", "chat-feed-a", "SLACK", "workspace-a", "user-a");
    await conversation("chat-a", "left", "leaving");
    await message("chat-a", "left", "gone-message", "Sender", "body");
    await step();
    await prisma.chatReadMessage.deleteMany({
      where: { connectionId: "chat-a" },
    });
    await prisma.chatReadConversation.deleteMany({
      where: { connectionId: "chat-a" },
    });
    await step(1000);
    expect(await engineIds("chat-a")).toEqual([]);
    expect(
      accepted
        .filter((i) => i.op === "delete")
        .every((i) => i.kind === "message"),
    ).toBe(true);
  });

  it("after 31 days the messages are gone and the conversation item is still there, same title, not sent again", async () => {
    await chat("chat-a", "chat-feed-a", "TEAMS", "tenant-a", "user-a");
    await conversation("chat-a", "named", "named conversation");
    await conversation("chat-a", "unnamed", null);
    await message(
      "chat-a",
      "named",
      "old-named",
      "Named Sender",
      "text",
      clock.getTime() - 31 * DAY,
    );
    await message(
      "chat-a",
      "unnamed",
      "old-unnamed",
      "Fallback Sender",
      "text",
      clock.getTime() - 31 * DAY,
    );
    await step();
    const before = await sentRows("chat-a");
    const count = accepted.length;

    await purgeExpiredChatMessages({ now: clock.getTime() });
    await step(1000);
    const after = await sentRows("chat-a");
    expect(after.map((r) => r.messageId).sort()).toEqual([
      "conversation/named",
      "conversation/unnamed",
    ]);
    expect(accepted).toHaveLength(count + 2);
    expect(accepted.filter((i) => i.op === "delete")).toHaveLength(2);
    for (const id of ["conversation/named", "conversation/unnamed"]) {
      const old = before.find((r) => r.messageId === id);
      const current = after.find((r) => r.messageId === id);
      expect(current?.version).toBe(old?.version);
    }
    expect(await engineItems("chat-a")).toMatchObject([
      { item_id: "conversation/named", title: "named conversation" },
      { item_id: "conversation/unnamed", title: "Fallback Sender" },
    ]);
  });

  it("words planted in message text are in no query, request, engine table or log line; no name or title in a log line", async () => {
    await chat("chat-a", "chat-feed-a", "SLACK", "workspace-a", "user-a");
    await conversation("chat-a", "private", "Secret Conversation");
    await message(
      "chat-a",
      "private",
      "private-message",
      "Secret Sender",
      "planted-secret-body",
    );
    const queries: string[] = [];
    const original = prisma.$queryRaw.bind(prisma);
    vi.spyOn(prisma, "$queryRaw").mockImplementation(
      (query: unknown, ...args: unknown[]) => {
        queries.push(String(query));
        return (original as any)(query, ...args);
      },
    );
    await step();
    const transaction = vi
      .spyOn(prisma, "$transaction")
      .mockImplementationOnce(async () => {
        throw new Error("made-up failure");
      });
    await runStoreFeeds(clock, frozenClock());
    transaction.mockRestore();

    const persisted = [
      ...queries,
      JSON.stringify(engine.requests),
      JSON.stringify(await prisma.engineOutbox.findMany()),
      JSON.stringify(await prisma.engineMailItem.findMany(), (_, value) =>
        typeof value === "bigint" ? String(value) : value,
      ),
      logged.join("\n"),
    ].join("\n");
    expect(persisted).not.toContain("planted-secret-body");
    expect(logged.join("\n")).not.toMatch(/Secret Conversation|Secret Sender/);
  });

  it("Slack: listed workspace sent, unlisted never, empty setting none, taken off the list gone from search at once and then removed; Teams unaffected", async () => {
    await chat("chat-a", "chat-feed-a", "SLACK", "workspace-a", "user-a");
    await chat("chat-b", "chat-feed-b", "SLACK", "workspace-b", "user-b");
    await chat("teams-a", "chat-feed-a", "TEAMS", "tenant-a", "user-a");
    for (const id of ["chat-a", "chat-b", "teams-a"]) {
      await conversation(id, "general", "listed topic");
      await message(id, "general", `message-${id}`, "Sender", "text");
    }
    await step();
    expect(await engineIds("chat-a")).toHaveLength(2);
    expect(await engineIds("teams-a")).toHaveLength(2);

    settings.ENGINE_SLACK_WORKSPACES = "";
    await step(1000);
    expect(await engineIds("chat-b")).toHaveLength(0);
    await step(1000);
    expect(await engineIds("chat-b")).toHaveLength(0);

    settings.ENGINE_SLACK_WORKSPACES = "workspace-a";
    await step(1000);
    expect(await engineIds("chat-b")).toHaveLength(0);
    expect(
      (await searchEngine("chat-feed-b", { query: "listed" })).items,
    ).toEqual([]);

    settings.ENGINE_SLACK_WORKSPACES = "";
    expect(
      (await searchEngine("chat-feed-a", { query: "listed" })).items.map(
        (i) => i.source,
      ),
    ).toEqual(["teams", "teams"]);
    await step(1000);
    expect(await engineIds("chat-a", true)).toEqual([]);
    expect(await engineIds("teams-a")).toHaveLength(2);
  });

  it("another account over an old link starts empty (Slack, Teams); the same account keeps its rows", async () => {
    for (const provider of ["SLACK", "TEAMS"] as const) {
      const id = provider === "SLACK" ? "chat-a" : "teams-a";
      const input = {
        emailAccountId: "chat-feed-a",
        provider,
        workspaceId: provider === "SLACK" ? "workspace-a" : "tenant-old",
        workspaceName: null,
        providerUserId: "old-user",
        accessToken: "made-up-old",
        refreshToken: null,
        expiresAt: null,
        scopes: "made-up",
        logger: createTestLogger(),
      };
      const first = await upsertChatReadConnection(input);
      await prisma.chatReadConnection.update({
        where: { id: first.id },
        data: { id },
      });
      await conversation(id, "old", "old conversation");
      await message(id, "old", "old-message", "Old Sender", "old text");
      const same = await upsertChatReadConnection(input);
      expect(same.id).toBe(id);
      expect(
        await prisma.chatReadMessage.count({ where: { connectionId: id } }),
      ).toBe(1);
      await step();
      const replacement = await upsertChatReadConnection({
        ...input,
        providerUserId: "new-user",
      });
      expect(replacement.id).not.toBe(id);
      expect(
        await prisma.chatReadMessage.count({
          where: { connectionId: replacement.id },
        }),
      ).toBe(0);
      await conversation(replacement.id, "new", "new conversation");
      await message(
        replacement.id,
        "new",
        "new-message",
        "New Sender",
        "new text",
      );
      await step(1000);
      expect(await engineIds(replacement.id)).toEqual([
        "conversation/new",
        "new-message",
      ]);
      await prisma.chatReadConnection.delete({ where: { id: replacement.id } });
    }
  });

  it("a stop before the commit, a replay and two runs at once: 1,200 messages arrive exactly once", async () => {
    await chat("chat-a", "chat-feed-a", "SLACK", "workspace-a", "user-a");
    await conversation("chat-a", "bulk", "bulk");
    await messages("chat-a", "bulk", 1200);
    const transaction = vi
      .spyOn(prisma, "$transaction")
      .mockImplementationOnce(async () => {
        throw new Error("made-up stop");
      });
    await runStoreFeeds(clock, frozenClock());
    transaction.mockRestore();
    expect(await prisma.engineOutbox.count()).toBe(0);
    await Promise.all([
      runStoreFeeds(clock, frozenClock()),
      runStoreFeeds(clock, frozenClock()),
    ]);
    await runEngineSync(clock, frozenClock());
    expect(
      accepted.filter((i) => !i.item_id.startsWith("conversation/")),
    ).toHaveLength(1200);
    expect(new Set(accepted.map((i) => `${i.item_id}:${i.op}`)).size).toBe(
      1201,
    );
  });

  it("no changes, nothing sent", async () => {
    await chat("chat-a", "chat-feed-a", "SLACK", "workspace-a", "user-a");
    await conversation("chat-a", "same", "same");
    await message("chat-a", "same", "same-message", "Sender", "text");
    await step();
    const count = accepted.length;
    await step(1000);
    expect(accepted).toHaveLength(count);
  });

  it("a renamed conversation gives one item with a higher version", async () => {
    await chat("chat-a", "chat-feed-a", "SLACK", "workspace-a", "user-a");
    await conversation("chat-a", "rename", "before");
    await step();
    const before = await sentRow("chat-a", "conversation/rename");
    await prisma.chatReadConversation.update({
      where: { id: "rename-chat-a" },
      data: { name: "after" },
    });
    await step(1000);
    const after = await sentRow("chat-a", "conversation/rename");
    expect(Number(after.version)).toBeGreaterThan(Number(before.version));
    expect(
      accepted.filter(
        (i) => i.item_id === "conversation/rename" && i.title === "after",
      ),
    ).toHaveLength(1);
  });

  it("deletions and conversations go before 3,000 waiting messages", async () => {
    await chat("chat-a", "chat-feed-a", "SLACK", "workspace-a", "user-a");
    await conversation("chat-a", "old", "old");
    await message("chat-a", "old", "deleted", "Sender", "text");
    await step();
    await prisma.chatReadMessage.delete({
      where: {
        connectionId_providerMessageId: {
          connectionId: "chat-a",
          providerMessageId: "deleted",
        },
      },
    });
    await conversation("chat-a", "new-conversation", "new");
    await messages("chat-a", "old", 3000);
    const rows = await prisma.$queryRaw<
      Array<{ item_id: string; is_delete: boolean }>
    >(chatDifferencesQuery((await connection("chat-a")).id, "chat-a"));
    expect(rows).toHaveLength(500);
    expect(rows[0]).toMatchObject({ item_id: "deleted", is_delete: true });
    expect(rows[1].item_id).toBe("conversation/new-conversation");
  });

  it("a message missing in the engine is sent again by the daily list", async () => {
    await chat("chat-a", "chat-feed-a", "SLACK", "workspace-a", "user-a");
    await conversation("chat-a", "daily", "daily");
    await message("chat-a", "daily", "missing", "Sender", "text");
    await step();
    const linked = await connection("chat-a");
    engine.connections.get(linked.id)?.items.delete("missing");
    await prisma.engineConnection.update({
      where: { id: linked.id },
      data: { nextFullListAt: clock },
    });
    await runEngineSync(clock, frozenClock());
    await step(1000);
    expect(accepted.filter((i) => i.item_id === "missing")).toHaveLength(2);
  });

  it("a failing chat link holds up no file link", async () => {
    await chat("chat-a", "chat-feed-a", "SLACK", "workspace-a", "user-a");
    await conversation("chat-a", "failure", "failure");
    await prisma.driveConnection.create({
      data: {
        id: "drive-chat",
        provider: "google",
        email: "made-up@example.invalid",
        emailAccountId: "chat-feed-a",
      },
    });
    await prisma.storageFile.create({
      data: {
        connectionKey: "drive-chat",
        fileId: "unaffected-file",
        name: "unaffected",
        source: "google",
        emailAccountId: "chat-feed-a",
        driveConnectionId: "drive-chat",
      },
    });
    const query = prisma.$queryRaw.bind(prisma);
    vi.spyOn(prisma, "$queryRaw").mockImplementation(
      (q: unknown, ...args: unknown[]) => {
        if (String(q).includes('FROM "ChatReadMessage"'))
          throw new Error("made-up chat failure");
        return (query as any)(q, ...args);
      },
    );
    await runStoreFeeds(clock, frozenClock());
    expect(
      await prisma.engineMailItem.findUnique({
        where: {
          connectionId_messageId: {
            connectionId: (await connection("drive-chat")).id,
            messageId: "unaffected-file",
          },
        },
      }),
    ).toBeTruthy();
  });

  it("engine off makes no query", async () => {
    settings.ENGINE_URL = undefined;
    const query = vi.spyOn(prisma, "$queryRaw");
    expect(await runStoreFeeds(clock, frozenClock())).toEqual({
      engine: "off",
    });
    expect(query).not.toHaveBeenCalled();
  });

  it("dates are right with a session in another time zone", async () => {
    await chat("chat-a", "chat-feed-a", "SLACK", "workspace-a", "user-a");
    await conversation("chat-a", "dates", "dates");
    await message(
      "chat-a",
      "dates",
      "dated",
      "Sender",
      "text",
      Date.parse("2026-12-25T00:00:00Z"),
    );
    await prisma.driveConnection.create({
      data: {
        id: "drive-chat",
        provider: "google",
        email: "made-up@example.invalid",
        emailAccountId: "chat-feed-a",
      },
    });
    await prisma.storageFile.create({
      data: {
        connectionKey: "drive-chat",
        fileId: "dated-file",
        name: "dated",
        source: "google",
        emailAccountId: "chat-feed-a",
        driveConnectionId: "drive-chat",
        providerCreatedAt: new Date("2026-12-25T00:00:00Z"),
      },
    });
    const inZone = async (zone: string) => {
      // SET LOCAL ends with the transaction, so the connection's time zone is
      // restored on commit and on rollback after a failure.
      const [, chatRows, fileRows, legacy] = await prisma.$transaction([
        prisma.$executeRawUnsafe(`SET LOCAL TIME ZONE '${zone}'`),
        prisma.$queryRaw<Array<{ payload: any }>>(
          chatDifferencesQuery("engine-placeholder", "chat-a"),
        ),
        prisma.$queryRaw<Array<{ payload: any }>>(
          fileDifferencesQuery("engine-placeholder", "drive-chat"),
        ),
        prisma.$queryRaw<Array<{ old: string }>>`
          SELECT to_char(timezone('UTC', "providerCreatedAt"),
            'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS old
          FROM "StorageFile" WHERE "fileId" = 'dated-file'`,
      ]);
      return {
        sentAt: chatRows.find((r) => r.payload.item_id === "dated")?.payload
          .dates.sent_at,
        createdAt: fileRows[0].payload.dates.created_at,
        payloads: JSON.stringify([
          chatRows.map((r) => r.payload),
          fileRows.map((r) => r.payload),
        ]),
        legacy: legacy[0].old,
      };
    };

    const newYork = await inZone("America/New_York");
    expect(newYork.sentAt).toBe("2026-12-25T00:00:00.000Z");
    expect(newYork.createdAt).toBe("2026-12-25T00:00:00.000Z");

    // In a UTC session the payload is exactly what the old expression sent,
    // so nothing is sent to the engine again.
    const utc = await inZone("UTC");
    expect(utc.legacy).toBe("2026-12-25T00:00:00.000Z");
    expect(utc.createdAt).toBe(utc.legacy);
    expect(utc.payloads).toBe(newYork.payloads);
  });
});

function frozenClock(afterMs = 0) {
  return createRunClock(new Date(clock.getTime() + afterMs), () => 0, 60_000);
}

async function step(afterMs = 0) {
  clock = new Date(clock.getTime() + afterMs);
  await runStoreFeeds(clock, frozenClock());
  await runEngineSync(clock, frozenClock());
}

async function seedUser(id: string) {
  await prisma.user.create({ data: { id, email: `${id}@example.invalid` } });
  const account = await prisma.account.create({
    data: { userId: id, provider: "google", providerAccountId: `${id}-google` },
  });
  await prisma.emailAccount.create({
    data: {
      id,
      email: `${id}@example.invalid`,
      userId: id,
      accountId: account.id,
    },
  });
}

async function chat(
  id: string,
  emailAccountId: string,
  provider: "SLACK" | "TEAMS",
  workspaceId: string,
  providerUserId: string,
) {
  await prisma.chatReadConnection.create({
    data: {
      id,
      emailAccountId,
      provider,
      workspaceId,
      providerUserId,
      scopes: "made-up",
    },
  });
}

async function conversation(
  connectionId: string,
  providerConversationId: string,
  name: string | null,
) {
  await prisma.chatReadConversation.create({
    data: {
      id: `${providerConversationId}-${connectionId}`,
      connectionId,
      providerConversationId,
      name,
      kind: providerConversationId === "unnamed" ? "GROUP_DM" : "CHANNEL",
      participantIds: [],
    },
  });
}

async function message(
  connectionId: string,
  conversationProviderId: string,
  providerMessageId: string,
  senderName: string,
  text: string,
  sentAt = clock.getTime(),
) {
  await prisma.chatReadMessage.create({
    data: {
      connectionId,
      conversationId: `${conversationProviderId}-${connectionId}`,
      providerMessageId,
      senderId: `sender-${connectionId}`,
      senderName,
      text,
      sentAt: new Date(sentAt),
      threadId: "thread-made-up",
    },
  });
}

function messages(
  connectionId: string,
  conversationProviderId: string,
  count: number,
) {
  return prisma.chatReadMessage.createMany({
    data: Array.from({ length: count }, (_, i) => ({
      connectionId,
      conversationId: `${conversationProviderId}-${connectionId}`,
      providerMessageId: `bulk-${String(i).padStart(4, "0")}`,
      senderId: "sender",
      senderName: "Bulk Sender",
      text: `made-up ${i}`,
      sentAt: clock,
    })),
  });
}

async function connection(sourceRowId: string) {
  return await prisma.engineConnection.findFirstOrThrow({
    where: { sourceRowId, retiredAt: null },
  });
}

async function sentRow(sourceRowId: string, messageId: string) {
  return await prisma.engineMailItem.findUniqueOrThrow({
    where: {
      connectionId_messageId: {
        connectionId: (await connection(sourceRowId)).id,
        messageId,
      },
    },
  });
}

async function sentRows(sourceRowId: string) {
  return await prisma.engineMailItem.findMany({
    where: { connectionId: (await connection(sourceRowId)).id },
  });
}

async function engineItems(sourceRowId: string) {
  return engine
    .visibleItems((await connection(sourceRowId)).id)
    .sort((a, b) => a.item_id.localeCompare(b.item_id));
}

async function engineIds(sourceRowId: string, includeRetired = false) {
  const rows = await prisma.engineConnection.findMany({
    where: { sourceRowId, ...(includeRetired ? {} : { retiredAt: null }) },
  });
  return rows
    .flatMap((c) => engine.visibleItems(c.id))
    .map((i) => i.item_id)
    .sort();
}

async function cleanup() {
  await prisma.engineOutbox.deleteMany();
  await prisma.engineConnection.deleteMany();
  await prisma.enginePerson.deleteMany();
  await prisma.user.deleteMany({ where: { id: { in: users } } });
}
