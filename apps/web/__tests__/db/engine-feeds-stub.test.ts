import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const settings = vi.hoisted(() => ({
  ENGINE_URL: process.env.ENGINE_STUB_URL,
  ENGINE_SERVICE_KEY: process.env.ENGINE_STUB_SERVICE_KEY,
  ENGINE_CLAIM_KEY: process.env.ENGINE_STUB_CLAIM_KEY,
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
import { createRunClock } from "@/utils/engine/run-clock";
import { runEngineSync } from "@/utils/engine/run";
import { searchEngine } from "@/utils/engine/search";
import { runStoreFeeds } from "@/utils/engine/store-feeds/run";
import "@/utils/engine/store-feeds/register";

const suffix = Math.random().toString(36).slice(2, 8);
const user = `engine-files-stub-${suffix}`;
const drive = `drive-files-stub-${suffix}`;
const clock = new Date("2026-12-25T10:00:00Z");

vi.setConfig({ testTimeout: 120_000 });

describe.skipIf(!process.env.RUN_DB_TESTS || !process.env.ENGINE_STUB_URL)(
  "Engine files feed against the engine stand-in",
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
      await prisma.driveConnection.create({
        data: {
          id: drive,
          provider: "google",
          email: `${user}@example.invalid`,
          emailAccountId: user,
        },
      });
      await prisma.storageFile.createMany({
        data: Array.from({ length: 300 }, (_, i) => ({
          connectionKey: drive,
          fileId: `stub-file-${i}`,
          name: `made-up-stub-file-${i}`,
          source: "google",
          emailAccountId: user,
          driveConnectionId: drive,
          providerCreatedAt: new Date("2026-12-01T00:00:00Z"),
          providerModifiedAt: new Date("2026-12-02T00:00:00Z"),
        })),
      });
    });
    afterAll(async () => {
      await prisma.engineOutbox.deleteMany();
      await prisma.engineConnection.deleteMany({
        where: { sourceRowId: drive },
      });
      await prisma.enginePerson.deleteMany({ where: { userId: user } });
      await prisma.user.delete({ where: { id: user } });
    });

    it("sends 300 files and finds every one", async () => {
      const frozen = createRunClock(clock, () => 0, 60_000);
      await runStoreFeeds(clock, frozen);
      await runEngineSync(clock, frozen);
      const result = await searchEngine(user, {
        query: "made-up-stub-file",
        limit: 500,
      });
      expect(result.items).toHaveLength(300);
      expect(new Set(result.items.map((i) => i.item_id)).size).toBe(300);
    });
  },
);
