import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Client } from "pg";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

// Isolated schema holding the table as it was before the migration.
describe.skipIf(!process.env.RUN_DB_TESTS)(
  "sent message open auto load migration",
  () => {
    let client: Client;
    let schema: string;

    beforeEach(async () => {
      client = new Client({ connectionString: process.env.DATABASE_URL });
      await client.connect();
      schema = `auto_load_${randomUUID().replaceAll("-", "")}`;
      await client.query(
        `CREATE SCHEMA "${schema}"; SET search_path TO "${schema}"`,
      );
      await client.query(`
        CREATE TABLE "SentMessageOpen" (
          "id" TEXT PRIMARY KEY,
          "firstOpenedAt" TIMESTAMP(3),
          "lastOpenedAt" TIMESTAMP(3),
          "openCount" INTEGER NOT NULL DEFAULT 0
        );
        INSERT INTO "SentMessageOpen" VALUES
          ('opened', '2026-12-01 10:00', '2026-12-02 10:00', 3),
          ('unopened', NULL, NULL, 0);
      `);
    });

    afterEach(async () => {
      await client.query(`DROP SCHEMA "${schema}" CASCADE`);
      await client.end();
    });

    it("only adds an empty column and leaves old rows as they are", async () => {
      await migrate();

      const rows = await client.query(
        'SELECT "id", "firstOpenedAt" IS NOT NULL AS opened, "openCount", "autoLoadedAt" FROM "SentMessageOpen" ORDER BY "id"',
      );
      expect(rows.rows).toEqual([
        { id: "opened", opened: true, openCount: 3, autoLoadedAt: null },
        { id: "unopened", opened: false, openCount: 0, autoLoadedAt: null },
      ]);
    });

    it("an automatic load, guarded as in the app, leaves an opened row alone", async () => {
      await migrate();

      for (const id of ["opened", "unopened"]) {
        await client.query(
          `UPDATE "SentMessageOpen" SET "autoLoadedAt" = now() WHERE "id" = $1 AND "firstOpenedAt" IS NULL`,
          [id],
        );
      }

      const rows = await client.query(
        'SELECT "id", "autoLoadedAt" IS NOT NULL AS auto, "openCount" FROM "SentMessageOpen" ORDER BY "id"',
      );
      expect(rows.rows).toEqual([
        { id: "opened", auto: false, openCount: 3 },
        { id: "unopened", auto: true, openCount: 0 },
      ]);
    });

    async function migrate() {
      const migration = await readFile(
        new URL(
          "../../prisma/migrations/20261226130000_sent_message_open_auto_loaded_at/migration.sql",
          import.meta.url,
        ),
        "utf8",
      );
      await client.query(migration);
    }
  },
);
