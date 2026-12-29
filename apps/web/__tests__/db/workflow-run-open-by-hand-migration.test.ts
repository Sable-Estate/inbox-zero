import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Client } from "pg";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

// Isolated schema holding the table as it was before the migration.
describe.skipIf(!process.env.RUN_DB_TESTS)(
  "one open run by hand migration",
  () => {
    let client: Client;
    let schema: string;

    beforeEach(async () => {
      client = new Client({ connectionString: process.env.DATABASE_URL });
      await client.connect();
      schema = `open_by_hand_${randomUUID().replaceAll("-", "")}`;
      await client.query(
        `CREATE SCHEMA "${schema}"; SET search_path TO "${schema}"`,
      );
      await client.query(`
        CREATE TABLE "WorkflowRun" (
          "id" TEXT PRIMARY KEY,
          "createdAt" TIMESTAMP(3) NOT NULL,
          "personId" TEXT NOT NULL,
          "workflowId" TEXT NOT NULL,
          "byHand" BOOLEAN NOT NULL DEFAULT false,
          "state" JSONB NOT NULL DEFAULT '{"phase":"running","text":"made-up draft"}',
          "finishedAt" TIMESTAMP(3)
        );
        INSERT INTO "WorkflowRun" ("id", "createdAt", "personId", "workflowId", "byHand", "finishedAt") VALUES
          ('old', '2026-12-01', 'p1', 'w1', true, NULL),
          ('new', '2026-12-02', 'p1', 'w1', true, NULL),
          ('done', '2026-11-01', 'p1', 'w1', true, '2026-11-02'),
          ('other-workflow', '2026-12-01', 'p1', 'w2', true, NULL),
          ('auto-1', '2026-12-01', 'p1', 'w1', false, NULL),
          ('auto-2', '2026-12-02', 'p1', 'w1', false, NULL);
      `);
    });

    afterEach(async () => {
      await client.query(`DROP SCHEMA "${schema}" CASCADE`);
      await client.end();
    });

    it("ends the older of two open runs by hand and keeps the newest", async () => {
      await migrate();

      const rows = await client.query(
        'SELECT "id", "finishedAt" IS NULL AS open FROM "WorkflowRun" ORDER BY "id"',
      );
      expect(rows.rows).toEqual([
        { id: "auto-1", open: true },
        { id: "auto-2", open: true },
        { id: "done", open: false },
        { id: "new", open: true },
        { id: "old", open: false },
        { id: "other-workflow", open: true },
      ]);
    });

    it("takes the state of the ended runs with it, text included", async () => {
      await migrate();

      const rows = await client.query(
        'SELECT "id", "state"::text AS state FROM "WorkflowRun" WHERE "id" IN (\'old\', \'new\')',
      );
      const byId = Object.fromEntries(rows.rows.map((r) => [r.id, r.state]));
      expect(byId.old).not.toContain("made-up draft");
      expect(JSON.parse(byId.old).phase).toBe("done");
      expect(byId.new).toContain("made-up draft");
    });

    it("refuses a second open run by hand afterwards", async () => {
      await migrate();
      await expect(
        client.query(
          `INSERT INTO "WorkflowRun" ("id", "createdAt", "personId", "workflowId", "byHand") VALUES ('third', now(), 'p1', 'w1', true)`,
        ),
      ).rejects.toThrow();
    });

    async function migrate() {
      const sql = await readFile(
        new URL(
          "../../prisma/migrations/20261227100000_workflow_run_one_open_by_hand/migration.sql",
          import.meta.url,
        ),
        "utf8",
      );
      await client.query(sql);
    }
  },
);
