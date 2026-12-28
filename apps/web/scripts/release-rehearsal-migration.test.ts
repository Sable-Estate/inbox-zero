import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { migrationChanges } from "./release-rehearsal-migration";

describe("migrationChanges", () => {
  it("throws when a migration has one known and one unknown statement", () => {
    const sql = [
      "-- AlterTable",
      'ALTER TABLE "Chat" ADD COLUMN "teamsThreadId" TEXT;',
      "",
      "-- AddForeignKey",
      'ALTER TABLE "Chat" ADD CONSTRAINT "Chat_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id");',
    ].join("\n");
    expect(() => migrationChanges(sql)).toThrow(/ADD CONSTRAINT/);
  });

  it("throws when one ALTER TABLE mixes ADD COLUMN with another clause", () => {
    const sql =
      'ALTER TABLE "Chat" ADD COLUMN "a" TEXT,\nADD CONSTRAINT "Chat_a_key" UNIQUE ("a");';
    expect(() => migrationChanges(sql)).toThrow();
  });

  it("reads every column of a multi-column ALTER TABLE", () => {
    const sql =
      'ALTER TABLE "Chat" ADD COLUMN "a" TEXT,\nADD COLUMN "b" DECIMAL(10,2) NOT NULL DEFAULT 0;';
    expect(migrationChanges(sql)).toEqual([
      { kind: "column", table: "Chat", column: "a" },
      { kind: "column", table: "Chat", column: "b" },
    ]);
  });

  it("reads the index of the cut-off migration", () => {
    const sql = readFileSync(
      path.join(
        migrationsDir,
        "20261217183501_index_pending_teams_memory/migration.sql",
      ),
      "utf8",
    );
    expect(migrationChanges(sql)).toEqual([
      { kind: "index", name: "ChatMessage_pendingTeamsMemory_idx" },
    ]);
  });

  it("throws when nothing in the migration is known", () => {
    expect(() => migrationChanges('DROP INDEX "x";')).toThrow();
  });
});

const migrationsDir = path.join(import.meta.dirname, "../prisma/migrations");
