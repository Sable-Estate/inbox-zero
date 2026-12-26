import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const settings = vi.hoisted(() => ({
  ENGINE_URL: process.env.ENGINE_STUB_URL,
  ENGINE_SERVICE_KEY: process.env.ENGINE_STUB_SERVICE_KEY,
  ENGINE_CLAIM_KEY: process.env.ENGINE_STUB_CLAIM_KEY,
  ENGINE_SLACK_WORKSPACES: "stub-workspace",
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

import prisma from "@/utils/prisma";
import { createEngineClaim } from "@/utils/engine/claim";
import { createRunClock } from "@/utils/engine/run-clock";
import { runEngineSync } from "@/utils/engine/run";
import { searchEngine } from "@/utils/engine/search";
import { runStoreFeeds } from "@/utils/engine/store-feeds/run";
import "@/utils/engine/store-feeds/register";
import { purgeExpiredChatMessages } from "@/utils/messaging/chat-read/store";

const suffix = Math.random().toString(36).slice(2, 8);
const user = `engine-chats-stub-${suffix}`;
const chat = `chat-stub-${suffix}`;
const conversation = `conversation-stub-${suffix}`;
const clock = new Date("2026-12-25T10:00:00Z");
const DAY = 86_400_000;

vi.setConfig({ testTimeout: 120_000 });

describe.skipIf(!process.env.RUN_DB_TESTS || !process.env.ENGINE_STUB_URL)(
  "Engine chat feed against the engine stand-in",
  () => {
    beforeAll(async () => {
      await prisma.user.create({
        data: { id: user, email: `${user}@example.invalid` },
      });
      const account = await prisma.account.create({
        data: {
          userId: user,
          provider: "google",
          providerAccountId: `${user}-google`,
        },
      });
      await prisma.emailAccount.create({
        data: {
          id: user,
          email: `${user}@example.invalid`,
          userId: user,
          accountId: account.id,
        },
      });
      await prisma.chatReadConnection.create({
        data: {
          id: chat,
          emailAccountId: user,
          provider: "SLACK",
          workspaceId: "stub-workspace",
          providerUserId: "stub-user",
          scopes: "made-up",
        },
      });
      await prisma.chatReadConversation.create({
        data: {
          id: conversation,
          connectionId: chat,
          providerConversationId: "stub-channel",
          name: "made-up-stub-conversation",
          kind: "CHANNEL",
          participantIds: [],
        },
      });
      await prisma.chatReadMessage.createMany({
        data: Array.from({ length: 300 }, (_, i) => ({
          connectionId: chat,
          conversationId: conversation,
          providerMessageId: `stub-message-${i}`,
          senderId: "stub-sender",
          senderName: "made-up-stub-sender",
          text: `not-sent-${i}`,
          sentAt: clock,
        })),
      });
    });
    afterAll(async () => {
      await prisma.engineOutbox.deleteMany();
      await prisma.engineConnection.deleteMany({
        where: { sourceRowId: chat },
      });
      await prisma.enginePerson.deleteMany({ where: { userId: user } });
      await prisma.user.delete({ where: { id: user } });
    });

    it("sends 300 messages and keeps a conversation tag after their expiry", async () => {
      const frozen = createRunClock(clock, () => 0, 60_000);
      await runStoreFeeds(clock, frozen);
      await runEngineSync(clock, frozen);
      const result = await searchEngine(user, {
        query: "made-up-stub-conversation",
        limit: 500,
      });
      expect(
        result.items.filter((i) => !i.item_id.startsWith("conversation/")),
      ).toHaveLength(300);

      const item = result.items.find(
        (i) => i.item_id === "conversation/stub-channel",
      );
      expect(item).toBeTruthy();
      const person = await prisma.enginePerson.findFirstOrThrow({
        where: { userId: user },
      });
      const claim = createEngineClaim({
        subject: { personId: person.id, orgId: person.orgId },
        key: settings.ENGINE_CLAIM_KEY!,
      });
      const headers = {
        authorization: `Bearer ${settings.ENGINE_SERVICE_KEY}`,
        "content-type": "application/json",
        "x-user-claim": claim,
      };
      const tagResponse = await fetch(`${settings.ENGINE_URL}/v1/tags`, {
        method: "POST",
        headers,
        body: JSON.stringify({ name: "made-up-tag", kind: "topic" }),
      });
      expect(tagResponse.ok).toBe(true);
      const tag = await tagResponse.json();
      const tagged = await fetch(
        `${settings.ENGINE_URL}/v1/tags/${tag.id}/items`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({
            items: [
              { connection_id: item!.connection_id, item_id: item!.item_id },
            ],
          }),
        },
      );
      expect(tagged.ok).toBe(true);

      await purgeExpiredChatMessages({ now: clock.getTime() + 31 * DAY });
      const later = new Date(clock.getTime() + 31 * DAY + 1000);
      const laterClock = createRunClock(later, () => 0, 60_000);
      await runStoreFeeds(later, laterClock);
      await runEngineSync(later, laterClock);
      const retained = await searchEngine(user, {
        query: "made-up-stub-conversation",
        limit: 500,
      });
      expect(retained.items).toHaveLength(1);
      expect(retained.items[0]).toMatchObject({
        item_id: "conversation/stub-channel",
        title: "made-up-stub-conversation",
        tags: [expect.objectContaining({ name: "made-up-tag", kind: "topic" })],
      });
    });
  },
);
