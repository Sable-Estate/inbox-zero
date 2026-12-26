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

    it("turns stored true into empty, keeps false, and a new mailbox is empty", async () => {
      const migration = await readFile(
        new URL(
          "../../prisma/migrations/20261226040000_open_tracking_choice/migration.sql",
          import.meta.url,
        ),
        "utf8",
      );
      await client.query(migration);
      await client.query(`INSERT INTO "EmailAccount" ("id") VALUES ('new')`);

      const rows = await client.query(
        'SELECT "id", "sentMessageOpenTrackingEnabled" AS v FROM "EmailAccount" ORDER BY "id"',
      );
      expect(rows.rows).toEqual([
        { id: "new", v: null },
        { id: "was-default", v: null },
        { id: "was-false", v: false },
        { id: "was-true", v: null },
      ]);
    });
  },
);
