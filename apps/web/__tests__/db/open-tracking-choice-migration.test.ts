import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Client } from "pg";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

// Isolated schema holding the column as it was before the migration.
describe.skipIf(!process.env.RUN_DB_TESTS)(
  "open tracking choice migration",
  () => {
    let client: Client;
    let schema: string;

    beforeEach(async () => {
      client = new Client({ connectionString: process.env.DATABASE_URL });
      await client.connect();
      schema = `open_tracking_${randomUUID().replaceAll("-", "")}`;
      await client.query(
        `CREATE SCHEMA "${schema}"; SET search_path TO "${schema}"`,
      );
      await client.query(`
      CREATE TABLE "EmailAccount" (
        "id" TEXT PRIMARY KEY,
        "sentMessageOpenTrackingEnabled" BOOLEAN NOT NULL DEFAULT true
      );
      INSERT INTO "EmailAccount" ("id", "sentMessageOpenTrackingEnabled") VALUES
        ('was-true', true), ('was-false', false);
      INSERT INTO "EmailAccount" ("id") VALUES ('was-default');
    `);
    });

    afterEach(async () => {
      await client.query(`DROP SCHEMA "${schema}" CASCADE`);
      await client.end();
    });

    it("copies false into the new column, leaves true empty, and keeps the old column as it was", async () => {
      await migrate();
      await client.query(`INSERT INTO "EmailAccount" ("id") VALUES ('new')`);

      const rows = await client.query(
        'SELECT "id", "sentMessageOpenTrackingChoice" AS choice, "sentMessageOpenTrackingEnabled" AS old FROM "EmailAccount" ORDER BY "id"',
      );
      expect(rows.rows).toEqual([
        { id: "new", choice: null, old: true },
        { id: "was-default", choice: null, old: true },
        { id: "was-false", choice: false, old: false },
        { id: "was-true", choice: null, old: true },
      ]);
    });

    it("keeps the old column required with its default, so an older version still reads a value", async () => {
      await migrate();

      const column = await client.query(
        `SELECT is_nullable, column_default FROM information_schema.columns
         WHERE table_schema = $1 AND table_name = 'EmailAccount' AND column_name = 'sentMessageOpenTrackingEnabled'`,
        [schema],
      );
      expect(column.rows).toEqual([
        { is_nullable: "NO", column_default: "true" },
      ]);
      await expect(
        client.query(
          `INSERT INTO "EmailAccount" ("id", "sentMessageOpenTrackingEnabled") VALUES ('x', NULL)`,
        ),
      ).rejects.toThrow();
    });

    async function migrate() {
      const migration = await readFile(
        new URL(
          "../../prisma/migrations/20261226040000_open_tracking_choice_column/migration.sql",
          import.meta.url,
        ),
        "utf8",
      );
      await client.query(migration);
    }
  },
);
