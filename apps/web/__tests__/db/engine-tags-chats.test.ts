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
import { ingest, putTagOn } from "@/utils/engine/client";
import { runEngineSync } from "@/utils/engine/run";
import { createRunClock } from "@/utils/engine/run-clock";
import { runStoreFeeds } from "@/utils/engine/store-feeds/run";
import "@/utils/engine/store-feeds/register";
import {
  createTagOnPlaces,
  deletePersonTag,
  restoreDeletedTag,
  setTagOnPlaces,
} from "@/utils/engine/tags/apply";
import { sendDueTagChanges } from "@/utils/engine/tags/changes";
import { placeKey, type TagPlace } from "@/utils/engine/tags/place-types";
import { readPlaceTags } from "@/utils/engine/tags/read";
import { taggedConversations } from "@/utils/engine/tags/tagged-conversations";
import {
  listChatConversations,
  purgeExpiredChatMessages,
} from "@/utils/messaging/chat-read/store";

const users = ["chat-tag-a", "chat-tag-b"];
const DAY = 86_400_000;
let engine: FakeEngine;
let clock: Date;

vi.setConfig({ testTimeout: 120_000 });

const place = (providerId: string, link: string): TagPlace => ({
  kind: "conversation",
  conversationId: `${providerId}-${link}`,
});

describe.skipIf(!process.env.RUN_DB_TESTS)("Engine tags on chats", () => {
  beforeEach(async () => {
    await cleanup();
    settings.ENGINE_URL = "http://engine.invalid";
    engine = new FakeEngine();
    vi.stubGlobal("fetch", (url: string, init: RequestInit) =>
      engine.fetch(url, init),
    );
    for (const level of ["log", "error", "warn", "info"] as const)
      vi.spyOn(console, level).mockImplementation(() => undefined);
    clock = new Date("2026-12-25T10:00:00Z");
    for (const id of users) await seedUser(id);
    await chat("link-a", "chat-tag-a", "SLACK", "workspace-a");
    await chat("link-b", "chat-tag-b", "SLACK", "workspace-a");
    await conversation("link-a", "general", "general");
    await conversation("link-a", "random", "random");
    await conversation("link-b", "general", "general");
    await step();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });
  afterAll(cleanup);

  it("a conversation takes a tag, reads it, and is found by the filter; the other person's same-named channel is not", async () => {
    const made = await createTagOnPlaces({
      userId: "chat-tag-a",
      name: "Customer",
      kind: "company",
      places: [place("general", "link-a")],
    });
    const key = placeKey(place("general", "link-a"));
    const read = await readPlaceTags("chat-tag-a", [
      place("general", "link-a"),
      place("random", "link-a"),
    ]);
    expect(read.tags[key]?.map((u) => u.name)).toEqual(["Customer"]);
    expect(read.tags[placeKey(place("random", "link-a"))]).toEqual([]);

    const { conversations: tagged, truncated } = await taggedConversations(
      "chat-tag-a",
      made!.tag.id,
    );
    expect(truncated).toBe(false);
    expect(tagged).toEqual([
      { chatConnectionId: "link-a", providerConversationIds: ["general"] },
    ]);
    const list = await listChatConversations({
      emailAccountId: "chat-tag-a",
      only: tagged,
    });
    expect(list.map((c) => c.id)).toEqual(["general-link-a"]);
    expect(
      await listChatConversations({ emailAccountId: "chat-tag-a", only: [] }),
    ).toEqual([]);
  });

  it("more than 10,000 tagged conversations: the filter says it stopped", async () => {
    const made = await createTagOnPlaces({
      userId: "chat-tag-a",
      name: "Huge",
      kind: "topic",
      places: [place("general", "link-a")],
    });
    const link = await prisma.engineConnection.findFirstOrThrow({
      where: { source: "slack", sourceRowId: "link-a", retiredAt: null },
    });
    const person = await prisma.enginePerson.findFirstOrThrow({
      where: { userId: "chat-tag-a" },
    });
    const ids = Array.from({ length: 10_001 }, (_, i) => `huge-${i}`);
    await ingest({
      person_id: person.id,
      org_id: person.orgId,
      connection_id: link.id,
      source: "slack",
      epoch: link.epoch,
      batch_id: "huge",
      items: ids.map((id) => ({
        item_id: `conversation/${id}`,
        kind: "message" as const,
        version: 1,
        op: "upsert" as const,
      })),
    });
    const subject = { personId: person.id, orgId: person.orgId };
    for (let i = 0; i < ids.length; i += 500)
      await putTagOn(subject, made!.tag.id, {
        items: ids.slice(i, i + 500).map((id) => ({
          connection_id: link.id,
          item_id: `conversation/${id}`,
        })),
      });
    const { truncated } = await taggedConversations("chat-tag-a", made!.tag.id);
    expect(truncated).toBe(true);
  });

  it("another person's conversation id takes no tag and shows none", async () => {
    const mine = await createTagOnPlaces({
      userId: "chat-tag-a",
      name: "Mine",
      kind: "topic",
      places: [],
    });
    const theirs = place("general", "link-b");
    await setTagOnPlaces({
      userId: "chat-tag-a",
      places: [theirs],
      tagId: mine!.tag.id,
      state: "on",
    });
    expect(await prisma.engineTagChange.count()).toBe(0);
    const read = await readPlaceTags("chat-tag-a", [theirs]);
    expect(read.unavailable).toEqual([placeKey(theirs)]);
    expect(
      await taggedConversations("chat-tag-b", mine!.tag.id).catch(() => "no"),
    ).toBe("no");
  });

  it("a conversation keeps its tag after 31 days", async () => {
    const made = await createTagOnPlaces({
      userId: "chat-tag-a",
      name: "Keeper",
      kind: "project",
      places: [place("general", "link-a")],
    });
    await message("link-a", "general", "old", clock.getTime() - 31 * DAY);
    await step();
    await purgeExpiredChatMessages({ now: clock.getTime() });
    await step(1000);
    const read = await readPlaceTags("chat-tag-a", [
      place("general", "link-a"),
    ]);
    expect(
      read.tags[placeKey(place("general", "link-a"))]?.map((u) => u.id),
    ).toEqual([made!.tag.id]);
  });

  it("engine down: the chip stays and the change arrives later, once; Undo of a deleted tag puts the conversation back", async () => {
    const t = await createTagOnPlaces({
      userId: "chat-tag-a",
      name: "Later",
      kind: "legal",
      places: [],
    });
    const p = place("general", "link-a");
    engine.down = 503;
    await setTagOnPlaces({
      userId: "chat-tag-a",
      places: [p],
      tagId: t!.tag.id,
      state: "on",
    });
    expect(
      (await readPlaceTags("chat-tag-a", [p], { offline: true })).tags[
        placeKey(p)
      ],
    ).toHaveLength(1);
    engine.down = null;
    await sendDueTagChanges(new Date(Date.now() + 3_600_000));
    expect(await prisma.engineTagChange.count()).toBe(0);
    expect(
      (await readPlaceTags("chat-tag-a", [p])).tags[placeKey(p)],
    ).toHaveLength(1);

    const deleted = await deletePersonTag("chat-tag-a", t!.tag.id);
    expect(deleted?.uses).toHaveLength(1);
    const back = await restoreDeletedTag({
      userId: "chat-tag-a",
      name: deleted!.tag.name,
      kind: deleted!.tag.kind,
      uses: deleted!.uses,
    });
    expect(
      (await readPlaceTags("chat-tag-a", [p])).tags[placeKey(p)]?.map(
        (u) => u.id,
      ),
    ).toEqual([back!.id]);
  });
});

function frozenClock() {
  return createRunClock(new Date(clock.getTime()), () => 0, 60_000);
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
) {
  await prisma.chatReadConnection.create({
    data: {
      id,
      emailAccountId,
      provider,
      workspaceId,
      providerUserId: `user-${id}`,
      scopes: "made-up",
    },
  });
}

async function conversation(
  connectionId: string,
  providerId: string,
  name: string,
) {
  await prisma.chatReadConversation.create({
    data: {
      id: `${providerId}-${connectionId}`,
      connectionId,
      providerConversationId: providerId,
      name,
      kind: "CHANNEL",
      participantIds: [],
    },
  });
}

async function message(
  connectionId: string,
  providerId: string,
  id: string,
  sentAt: number,
) {
  await prisma.chatReadMessage.create({
    data: {
      connectionId,
      conversationId: `${providerId}-${connectionId}`,
      providerMessageId: id,
      senderId: "sender",
      senderName: "Made-up Sender",
      text: "made-up text",
      sentAt: new Date(sentAt),
    },
  });
}

async function cleanup() {
  await prisma.engineOutbox.deleteMany();
  await prisma.engineConnection.deleteMany();
  await prisma.enginePerson.deleteMany();
  await prisma.user.deleteMany({ where: { id: { in: users } } });
}
