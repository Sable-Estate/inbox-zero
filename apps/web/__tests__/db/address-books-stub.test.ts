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
import { runBookSync } from "@/utils/engine/address-books/sync";
import type {
  BookPage,
  BookRef,
  BookSource,
} from "@/utils/engine/address-books/types";
import { listAddressBooks } from "@/utils/engine/client";
import { ensureEngineConnection } from "@/utils/engine/identity";

const suffix = Math.random().toString(36).slice(2, 8);
const user = `engine-books-stub-${suffix}`;
const clock = new Date("2026-12-26T10:00:00Z");

vi.setConfig({ testTimeout: 120_000 });

// 2,500 made-up people in pages of 1,000, against the engine's own stand-in.
const people = Array.from({ length: 2500 }, (_, i) => ({
  entry_id: `people/stub${i}`,
  name: `Made Up ${i}`,
  addresses: [`stub${i}@example.invalid`],
}));
const source: BookSource = {
  grantKey: () => "stub",
  async discover() {
    return { books: [{ book: "saved", kind: "saved" }], denied: ["other"] };
  },
  async readPage({
    cursor,
  }: {
    book: BookRef;
    cursor: string | null;
  }): Promise<BookPage> {
    const start = Number(cursor ?? 0);
    const next = start + 1000;
    return {
      entries: people.slice(start, next),
      removed: [],
      nextCursor: next < people.length ? String(next) : null,
      token: next < people.length ? null : "stub-token",
    };
  },
};

describe.skipIf(!process.env.RUN_DB_TESTS || !process.env.ENGINE_STUB_URL)(
  "Address books against the engine stand-in",
  () => {
    let connectionId: string;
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
      const link = await ensureEngineConnection({
        source: "gmail",
        sourceRowId: user,
        now: clock,
      });
      connectionId = link!.connectionId;
    });
    afterAll(async () => {
      await prisma.engineOutbox.deleteMany();
      await prisma.engineConnection.deleteMany({
        where: { sourceRowId: user },
      });
      await prisma.enginePerson.deleteMany({ where: { userId: user } });
      await prisma.user.delete({ where: { id: user } });
    });

    it("brings in a book of 2,500 in three pages and the engine lists it", async () => {
      await runBookSync({
        connectionId,
        clock: { now: () => clock, expired: () => false },
        openSource: async () => source,
      });
      const row = await prisma.engineAddressBook.findFirstOrThrow({
        where: { connectionId },
      });
      expect(row).toMatchObject({ entryCount: 2500, syncToken: "stub-token" });
      const person = await prisma.enginePerson.findFirstOrThrow({
        where: { userId: user },
      });
      const listing = await listAddressBooks({
        personId: person.id,
        orgId: person.orgId,
      });
      expect(listing.books).toContainEqual({
        connection_id: connectionId,
        book: "saved",
        kind: "saved",
        last_run: row.lastRunId,
        needs_full: false,
        entry_count: 2500,
      });
    });
  },
);
