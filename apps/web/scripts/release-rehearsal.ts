// Release rehearsal: moves a filled database from the old version's schema to
// this branch's schema, proves the repairs for stopped upgrades and proves the
// old version still runs on the result.
//
//   pnpm -F inbox-zero-ai release-rehearsal <old-worktree> <tests|stopped|upgrade>
//
// The address comes only from getTestDatabaseUrl (a disposable loopback
// database). Every part empties the schema "public" first.
import { spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client } from "pg";
import { getTestDatabaseUrl } from "./test-database-url";

type Snapshot = Map<string, { rows: number; checksum: string }>;
type Column = {
  table: string;
  name: string;
  typeName: string;
  typeKind: string;
  format: string;
  modifier: number;
  notNull: boolean;
  hasDefault: boolean;
  generated: boolean;
};
type ForeignKey = {
  table: string;
  parent: string;
  columns: string[];
  parentColumns: string[];
};

const PARTS = ["tests", "stopped", "upgrade"];
const PRISMA_ADVISORY_KEY = 72_707_369;
const DEPLOY_LIMIT_SECONDS = 320;
// Rows the catalog cannot invent: columns tied together by CHECK constraints.
const HAND_COLUMNS: Record<string, Record<string, string>> = {
  ContactResearch: {
    found: "false",
    role: "NULL",
    confidence: "NULL",
    company: "NULL",
  },
  Action: {
    messagingChannelId: "NULL",
    messagingChannelEmailAccountId: "NULL",
  },
  EmailAccount: { sensitiveDataPolicy: `'ALLOW'` },
};
const BIG_TABLES: Record<string, number> = { ExecutedRule: 100_000 };

const webDir = path.resolve(import.meta.dirname, "..");
const repoRoot = path.resolve(webDir, "../..");
const docsPath = path.join(repoRoot, "docs/release-1.md");

const open: string[] = [];
const survivors: string[] = [];
let databaseUrl = "";
let oldWeb = "";
let db: Client;

main().catch((error) => {
  console.error(`FAIL: ${error instanceof Error ? error.message : error}`);
  process.exit(1);
});

async function main() {
  const [oldDir, part, ...extra] = process.argv.slice(2);
  if (!oldDir || !part || extra.length || !PARTS.includes(part)) {
    throw new Error(
      `usage: release-rehearsal <old-worktree> <${PARTS.join("|")}>`,
    );
  }
  oldWeb = path.resolve(oldDir, "apps/web");
  if (!existsSync(path.join(oldWeb, "prisma/migrations"))) {
    throw new Error(
      `${oldDir} is not an OLD worktree (no apps/web/prisma/migrations)`,
    );
  }
  if (
    !existsSync(path.join(oldWeb, "node_modules")) &&
    !existsSync(path.join(oldDir, "node_modules"))
  ) {
    throw new Error(`${oldDir} has no installed dependencies`);
  }
  databaseUrl = getTestDatabaseUrl(process.env);

  db = new Client({ connectionString: databaseUrl });
  await db.connect();
  const { rows } = await db.query("show server_version");
  console.log(`server_version ${rows[0].server_version}`);
  try {
    if (part === "tests") await partTests();
    if (part === "stopped") await partStopped();
    if (part === "upgrade") await partUpgrade();
  } finally {
    await db.end().catch(() => {});
  }
  if (survivors.length)
    console.log(
      `survivors of the SIGTERM (repair step 1 ends them):\n${survivors.map((line) => `- ${line}`).join("\n")}`,
    );
  console.log(`PASS: ${part}`);
  if (open.length)
    console.log(`OPEN:\n${open.map((line) => `- ${line}`).join("\n")}`);
}

// ---------------------------------------------------------------- parts

async function partTests() {
  await emptySchema();
  await oldMigrate();
  const first = await runOldDatabaseTests("empty OLD schema");
  await emptySchema();
  await oldMigrate();
  await newMigrate();
  const second = await runOldDatabaseTests(
    "OLD schema after the new migrations",
  );
  const onlySecond = [...second].filter((name) => !first.has(name));
  if (onlySecond.length) {
    throw new Error(
      `fail only after the new migrations:\n${onlySecond.join("\n")}`,
    );
  }
  console.log(`tests failing on both: ${first.size}`);
  for (const name of first) console.log(`  both: ${name}`);
}

async function partUpgrade() {
  await emptySchema();
  await oldMigrate();
  const oldColumns = await columnNames();
  await fillAll();
  const before = await snapshot(oldColumns);
  printSnapshot("before", before);

  const started = Date.now();
  const deploy = await newMigrate(false);
  const seconds = (Date.now() - started) / 1000;
  console.log(
    `new migrate deploy: exit ${deploy.code}, ${seconds.toFixed(1)} s`,
  );
  if (deploy.code !== 0) throw new Error("new migrate deploy failed");
  if (seconds > DEPLOY_LIMIT_SECONDS) {
    open.push(
      `the deploy took ${seconds.toFixed(0)} s, above the ${DEPLOY_LIMIT_SECONDS} s of migrate.sh`,
    );
  }

  await assertEveryMigrationFinished();
  await assertUnchanged(oldColumns, before, "after the upgrade");
  printSnapshot("after", await snapshot(oldColumns));
  await wayBack();
}

async function partStopped() {
  const concurrent = concurrentMigrations();
  console.log(
    `new migrations with CONCURRENTLY: ${concurrent.map((m) => m.name).join(", ")}`,
  );

  const firstExecutedRuleMigration = firstNewMigrationTouching("ExecutedRule");
  console.log(
    `first new migration that touches "ExecutedRule": ${firstExecutedRuleMigration}`,
  );

  await refusedCase();
  await cutOffCase(
    {
      label: "normal migration",
      lockTable: "ExecutedRule",
      expected: firstExecutedRuleMigration,
    },
    "end survivors first",
  );
  await cutOffCase(
    {
      label: "normal migration",
      lockTable: "ExecutedRule",
      expected: firstExecutedRuleMigration,
    },
    "release lock first",
  );
  for (const migration of concurrent) {
    for (const order of [
      "end survivors first",
      "release lock first",
    ] as const) {
      await cutOffCase(
        {
          label: migration.name,
          lockTable: migration.table,
          expected: migration.name,
        },
        order,
      );
    }
  }
}

// ---------------------------------------------------------------- stopped cases

async function refusedCase() {
  console.log("\n== refused: equal sign-in domains");
  const oldColumns = await freshFilled();
  const { rows: providers } = await db.query(
    `SELECT id FROM "ssoProvider" ORDER BY id LIMIT 2`,
  );
  if (providers.length < 2)
    throw new Error("fill left fewer than two ssoProvider rows");
  const [kept, changed] = providers.map((row) => row.id as string);
  await db.query(
    `UPDATE "ssoProvider" SET domain = 'Example.test' WHERE id = $1`,
    [kept],
  );
  await db.query(
    `UPDATE "ssoProvider" SET domain = '  example.test ' WHERE id = $1`,
    [changed],
  );
  const skip = { table: "ssoProvider", id: changed };
  const before = await snapshot(oldColumns, skip);

  const deploy = await newMigrate(false);
  if (deploy.code === 0)
    throw new Error("migrate deploy should refuse equal domains");
  const unfinished = await unfinishedMigrations();
  console.log(`unfinished: ${unfinished.join(", ")}`);
  if (unfinished.join() !== "20261225150000_unique_sso_provider_domain") {
    throw new Error(
      `expected the refusal of 20261225150000_unique_sso_provider_domain, got ${unfinished.join() || "none"}`,
    );
  }
  const pair = await db.query(docSql("equal-domains"));
  if (pair.rows.length !== 1)
    throw new Error(
      "the page's SELECT for equal domains must return the pair before the repair",
    );
  console.log(
    `SELECT for equal domains before repair: ${JSON.stringify(pair.rows)}`,
  );

  await repairStep1();
  const { rows: row } = await db.query(
    `SELECT id, domain FROM "ssoProvider" WHERE id = $1`,
    [changed],
  );
  const after = "example-changed.test";
  await db.query(`UPDATE "ssoProvider" SET domain = $2 WHERE id = $1`, [
    changed,
    after,
  ]);
  console.log(
    `ssoProvider ${changed}: domain "${row[0].domain}" -> "${after}"`,
  );
  const none = await db.query(docSql("equal-domains"));
  if (none.rows.length)
    throw new Error(
      "the page's SELECT for equal domains must return nothing after the repair",
    );
  await assertUnchanged(oldColumns, before, "after step 2", skip);
  await oldClient();
  await repairStep3(unfinished[0]);
  await repairStep4();
  await assertUnchanged(oldColumns, before, "after step 4", skip);
}

async function cutOffCase(
  target: { label: string; lockTable: string; expected: string },
  order: "end survivors first" | "release lock first",
) {
  console.log(`\n== cut off in ${target.label}, ${order}`);
  const oldColumns = await freshFilled();
  const before = await snapshot(oldColumns);

  const holder = new Client({ connectionString: databaseUrl });
  await holder.connect();
  await holder.query("BEGIN");
  // An update of a non-key column locks only this table, not its parents.
  const column = await unindexedColumn(target.lockTable);
  await holder.query(
    `UPDATE "${target.lockTable}" SET "${column}" = "${column}" WHERE ctid = (SELECT ctid FROM "${target.lockTable}" LIMIT 1)`,
  );
  // The app's own advisory lock must survive the repair's session search.
  const appLock = new Client({ connectionString: databaseUrl });
  await appLock.connect();
  await appLock.query("BEGIN");
  await appLock.query(
    `SELECT pg_advisory_xact_lock(hashtextextended('mail-work:rehearsal', 0))`,
  );
  let released = false;
  const release = async () => {
    if (released) return;
    released = true;
    await holder.query("ROLLBACK");
  };

  try {
    const cli = startPrisma(newWebCommand(), webDir);
    const waiting = await waitForLockWait(holder);
    console.log(
      `stopped run waits: pid ${waiting.pid}, ${waiting.query.slice(0, 70).replace(/\s+/g, " ")}`,
    );
    const children = childPids(cli.child.pid as number);
    process.kill(cli.child.pid as number, "SIGTERM");
    const exit = await cli.done;
    console.log(`prisma CLI ended: code ${exit.code}, signal ${exit.signal}`);
    await sleep(1000);
    const engines = children.filter(isAlive);
    const sessions = await db.query(
      "SELECT pid FROM pg_stat_activity WHERE pid = $1",
      [waiting.pid],
    );
    console.log(
      `survivors: schema-engine processes [${engines.join(", ")}], database sessions [${sessions.rows.map((r) => r.pid).join(", ")}]`,
    );
    if (engines.length || sessions.rows.length) {
      survivors.push(
        `${target.label} (${order}): SIGTERM to the Prisma CLI left ${engines.length} schema-engine process(es) and ${sessions.rows.length} database session(s)`,
      );
    }

    if (order === "release lock first") {
      await release();
      await waitUntil(async () => !engines.some(isAlive), 60_000);
      console.log(
        `survivors after the lock was released: schema-engine [${engines.filter(isAlive).join(", ")}]`,
      );
    }

    // Step 1: end the stopped run's own session and a surviving engine.
    await repairStep1(engines);
    // Step 2: remove the cause.
    await release();
    await appLock.query("SELECT 1");
    console.log(
      "step 2: lock released; the app's mail-work lock session is still alive",
    );

    const unfinished = await unfinishedMigrations();
    console.log(`unfinished: ${unfinished.join(", ") || "none"}`);
    const deploy = await newMigrate(false);
    if (unfinished.length === 0) {
      if (order !== "release lock first")
        throw new Error("expected an unfinished migration");
      console.log(
        "a surviving schema engine recorded the migration as finished; repair step 3 skipped",
      );
      if (deploy.code !== 0)
        throw new Error(
          "deploy should end with 0 when the migration was recorded as finished",
        );
    } else {
      if (unfinished.length !== 1)
        throw new Error(
          `expected one unfinished migration, got ${unfinished.join()}`,
        );
      if (unfinished[0] !== target.expected) {
        throw new Error(
          `expected ${target.expected} to be unfinished, got ${unfinished[0]}`,
        );
      }
      if (deploy.code === 0)
        throw new Error("migrate deploy without repair must end with an error");
      console.log(
        "migrate deploy without repair ends with an error, as expected",
      );
      await assertUnchanged(oldColumns, before, "after step 2");
      await oldClient();
      await repairStep3(unfinished[0]);
    }
    await repairStep4();
    await assertUnchanged(oldColumns, before, "after step 4");
  } finally {
    await release().catch(() => {});
    await holder.end().catch(() => {});
    await appLock.end().catch(() => {});
  }
}

async function repairStep1(engines: number[] = []) {
  for (const pid of engines.filter(isAlive)) {
    process.kill(pid, "SIGKILL");
    console.log(`step 1: ended schema-engine process ${pid}`);
  }
  const found = await db.query(docSql("stopped-session"));
  console.log(
    `step 1: the page's SELECT found ${found.rows.length} session(s)`,
  );
  for (const row of found.rows) {
    await db.query("SELECT pg_terminate_backend($1)", [row.pid]);
    console.log(`step 1: ended session ${row.pid}`);
  }
  const app = await db.query(
    `SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND granted AND pid <> pg_backend_pid()
       AND NOT (classid = 0 AND objid = ${PRISMA_ADVISORY_KEY} AND objsubid = 1)`,
  );
  if (found.rows.some((row) => row.pid === undefined))
    throw new Error("the page's SELECT must return a pid column");
  console.log(`step 1: other advisory locks still held: ${app.rows[0].n}`);
  await waitUntil(
    async () => (await db.query(docSql("stopped-session"))).rows.length === 0,
    15_000,
  );
}

async function repairStep3(name: string) {
  const sql = readFileSync(
    path.join(webDir, "prisma/migrations", name, "migration.sql"),
    "utf8",
  );
  const wholly = await migrationIsInDatabase(sql);
  if (wholly) {
    await prismaNew(["migrate", "resolve", "--applied", name]);
    console.log(
      `step 3: the change of ${name} is wholly in the database: resolve --applied`,
    );
    return;
  }
  const invalid = await db.query(
    `SELECT c.relname FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
      WHERE NOT i.indisvalid AND c.relnamespace = 'public'::regnamespace`,
  );
  for (const row of invalid.rows) {
    await db.query(`DROP INDEX IF EXISTS "${row.relname}"`);
    console.log(`step 3: dropped unusable index ${row.relname}`);
  }
  await prismaNew(["migrate", "resolve", "--rolled-back", name]);
  console.log(
    `step 3: the change of ${name} is not wholly in the database: resolve --rolled-back`,
  );
}

async function repairStep4() {
  const deploy = await newMigrate(false);
  if (deploy.code !== 0)
    throw new Error("step 4: migrate deploy must end with 0");
  console.log("step 4: migrate deploy ended with 0");
  await assertEveryMigrationFinished();
}

async function migrationIsInDatabase(sql: string) {
  const checks: Promise<boolean>[] = [];
  for (const match of sql.matchAll(
    /CREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:CONCURRENTLY\s+)?"([^"]+)"/g,
  )) {
    checks.push(
      db
        .query(
          "SELECT i.indisvalid FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid WHERE c.relname = $1",
          [match[1]],
        )
        .then((r) => r.rows.length === 1 && r.rows[0].indisvalid === true),
    );
  }
  for (const match of sql.matchAll(
    /ALTER TABLE "([^"]+)"\s+ADD COLUMN\s+"([^"]+)"/g,
  )) {
    checks.push(
      db
        .query(
          `SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1 AND column_name = $2`,
          [match[1], match[2]],
        )
        .then((r) => r.rows.length === 1),
    );
  }
  for (const match of sql.matchAll(/CREATE TABLE "([^"]+)"/g)) {
    checks.push(
      db
        .query("SELECT to_regclass($1) AS t", [`public."${match[1]}"`])
        .then((r) => r.rows[0].t !== null),
    );
  }
  if (!checks.length)
    throw new Error(
      "repair step 3 cannot tell what this migration changes; extend migrationIsInDatabase",
    );
  return (await Promise.all(checks)).every(Boolean);
}

// ---------------------------------------------------------------- way back

async function wayBack() {
  console.log("\n== way back");
  const ids: Record<string, string[]> = {};
  const added = async (
    table: string,
    tag: string,
    overrides: Record<string, string>,
    n = 1,
  ) => {
    ids[table] = [
      ...(ids[table] ?? []),
      ...(await insertRows(table, n, tag, overrides)),
    ];
  };
  await added("ScheduledEmail", "wb1", {
    status: `'PENDING'`,
    heldForUndo: "false",
  });
  await added("ScheduledEmail", "wb2", {
    status: `'PENDING'`,
    heldForUndo: "true",
  });
  await added("ExecutedAction", "wb", { draftId: `'draft-wb-' || g.i` });
  await added("ScheduledAction", "wb", {
    status: `'PENDING'`,
    executedActionId: `'${ids.ExecutedAction[0]}'`,
  });
  await added("SnoozedThread", "wb", { status: `'PENDING'` });
  await added("MailWork", "wb", {});
  await added("Chat", "wb", { teamsThreadId: `'teams-thread-wb-' || g.i` });
  const waitingBefore = await rowChecksums(ids);

  const old = await oldPrisma(["migrate", "deploy"]);
  if (old.code !== 0)
    throw new Error(
      "OLD's migrate deploy must end with 0 on the upgraded database",
    );
  console.log("OLD migrate deploy: exit 0");
  await oldClient(ids);
  const waitingAfter = await rowChecksums(ids);
  for (const [table, sum] of waitingBefore) {
    if (waitingAfter.get(table) !== sum)
      throw new Error(`waiting rows of ${table} changed after OLD ran`);
  }
  console.log(
    `waiting rows unchanged: ${[...waitingBefore.keys()].join(", ")}`,
  );
}

async function rowChecksums(ids: Record<string, string[]>) {
  const out = new Map<string, string>();
  for (const [table, list] of Object.entries(ids)) {
    const { rows } = await db.query(
      `SELECT md5(coalesce(string_agg(t::text, '|' ORDER BY t::text), '')) AS sum FROM "${table}" t WHERE ${await rowKey(table, "t")} = ANY($1)`,
      [list],
    );
    out.set(table, `${list.length}:${rows[0].sum}`);
  }
  return out;
}

// ---------------------------------------------------------------- database

async function emptySchema() {
  await db.query("DROP SCHEMA public CASCADE");
  await db.query("CREATE SCHEMA public");
}

async function freshFilled() {
  await emptySchema();
  await oldMigrate();
  const oldColumns = await columnNames();
  await fillAll();
  return oldColumns;
}

async function columnNames() {
  const { rows } = await db.query(
    `SELECT c.relname AS t, array_agg(a.attname::text ORDER BY a.attnum) AS cols
       FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid
      WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r' AND a.attnum > 0 AND NOT a.attisdropped
      GROUP BY c.relname`,
  );
  return new Map<string, string[]>(
    rows.map((r) => [r.t as string, r.cols as string[]]),
  );
}

async function snapshot(
  oldColumns: Map<string, string[]>,
  skip?: { table: string; id: string },
) {
  const current = await columnNames();
  const result: Snapshot = new Map();
  for (const [table, oldCols] of oldColumns) {
    if (table === "_prisma_migrations") continue;
    const now = current.get(table);
    if (!now) throw new Error(`table ${table} is gone`);
    const missing = oldCols.filter((c) => !now.includes(c));
    if (missing.length)
      throw new Error(
        `table ${table} lost old column(s) ${missing.join(", ")}`,
      );
    const added = now.filter((c) => !oldCols.includes(c));
    const where =
      skip?.table === table
        ? `WHERE t."id" <> '${skip.id.replace(/'/g, "''")}'`
        : "";
    const { rows } = await db.query(
      `SELECT count(*)::int AS n, md5(coalesce(string_agg(r, E'\\n' ORDER BY r), '')) AS sum
         FROM (SELECT (to_jsonb(t) - $1::text[])::text AS r FROM "${table}" t ${where}) s`,
      [added],
    );
    result.set(table, { rows: rows[0].n, checksum: rows[0].sum });
  }
  return result;
}

async function assertUnchanged(
  oldColumns: Map<string, string[]>,
  before: Snapshot,
  when: string,
  skip?: { table: string; id: string },
) {
  const after = await snapshot(oldColumns, skip);
  const bad = [...before].filter(([table, b]) => {
    const a = after.get(table);
    return !a || a.rows !== b.rows || a.checksum !== b.checksum;
  });
  if (bad.length) {
    throw new Error(
      `old rows changed ${when} in table(s): ${bad.map(([t, b]) => `${t} (${b.rows} -> ${after.get(t)?.rows})`).join(", ")}`,
    );
  }
  console.log(`old rows unchanged ${when} (${before.size} tables)`);
}

function printSnapshot(label: string, snap: Snapshot) {
  console.log(`row counts and checksums ${label}:`);
  for (const [table, s] of snap)
    console.log(
      `  ${table.padEnd(34)} ${String(s.rows).padStart(7)}  ${s.checksum}`,
    );
}

async function unfinishedMigrations() {
  const { rows } = await db.query(
    "SELECT migration_name FROM _prisma_migrations WHERE finished_at IS NULL AND rolled_back_at IS NULL ORDER BY migration_name",
  );
  return rows.map((r) => r.migration_name as string);
}

async function assertEveryMigrationFinished() {
  const folders = readdirSync(path.join(webDir, "prisma/migrations"), {
    withFileTypes: true,
  })
    .filter((e) => e.isDirectory())
    .map((e) => e.name);
  const { rows } = await db.query(
    "SELECT migration_name FROM _prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL",
  );
  const done = new Set(rows.map((r) => r.migration_name));
  const missing = folders.filter((f) => !done.has(f));
  if (missing.length)
    throw new Error(`migrations not finished: ${missing.join(", ")}`);
  console.log(`every one of ${folders.length} migration folders is finished`);
}

// The row's primary key as text: its "id", or its key columns as a row value.
async function rowKey(table: string, alias?: string) {
  const { rows } = await db.query(
    `SELECT array_agg(a.attname::text ORDER BY k.ord) AS cols
       FROM pg_index i, unnest(i.indkey) WITH ORDINALITY AS k(num, ord)
       JOIN pg_attribute a ON a.attnum = k.num
      WHERE i.indrelid = $1::regclass AND i.indisprimary AND a.attrelid = i.indrelid`,
    [`public."${table}"`],
  );
  const cols: string[] | null = rows[0].cols;
  if (!cols) throw new Error(`${table} has no primary key`);
  const quoted = cols.map((c) => (alias ? `${alias}."${c}"` : `"${c}"`));
  return cols.length === 1
    ? `${quoted[0]}::text`
    : `ROW(${quoted.join(", ")})::text`;
}

async function unindexedColumn(table: string) {
  const { rows } = await db.query(
    `SELECT a.attname FROM pg_attribute a
      WHERE a.attrelid = $1::regclass AND a.attnum > 0 AND NOT a.attisdropped
        AND NOT EXISTS (SELECT 1 FROM pg_index i WHERE i.indrelid = a.attrelid AND a.attnum = ANY(i.indkey))
        AND NOT EXISTS (SELECT 1 FROM pg_constraint k WHERE k.conrelid = a.attrelid AND a.attnum = ANY(k.conkey))
      ORDER BY a.attnum LIMIT 1`,
    [`public."${table}"`],
  );
  if (!rows.length)
    throw new Error(
      `${table} has no column outside every index and constraint`,
    );
  return rows[0].attname as string;
}

async function waitForLockWait(holder: Client) {
  const holderPid = (await holder.query("SELECT pg_backend_pid() AS pid"))
    .rows[0].pid;
  let found: { pid: number; query: string } | undefined;
  await waitUntil(async () => {
    const { rows } = await db.query(
      `SELECT pid, query FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock' AND pid NOT IN ($1, pg_backend_pid())`,
      [holderPid],
    );
    found = rows[0];
    return !!found;
  }, 180_000);
  return found as { pid: number; query: string };
}

// ---------------------------------------------------------------- filling

async function fillAll() {
  const columns = await readColumns();
  const keys = await readForeignKeys();
  const order = fillOrder([...new Set(columns.map((c) => c.table))], keys);
  for (const table of order) {
    await insertRows(
      table,
      BIG_TABLES[table] ?? 2,
      "fill",
      HAND_COLUMNS[table] ?? {},
    );
  }
  const { rows } = await db.query(
    `SELECT c.relname AS t, (xpath('/row/n/text()', query_to_xml(format('SELECT count(*) AS n FROM %I', c.relname), false, true, '')))[1]::text::int AS n
       FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r' AND c.relname <> '_prisma_migrations'`,
  );
  const empty = rows.filter((r) => r.n === 0).map((r) => r.t);
  if (empty.length) throw new Error(`fill left empty: ${empty.join(", ")}`);
  console.log(
    `filled ${rows.length} tables; ExecutedRule has ${rows.find((r) => r.t === "ExecutedRule")?.n} rows`,
  );
}

async function insertRows(
  table: string,
  count: number,
  tag: string,
  overrides: Record<string, string>,
) {
  const columns = (await readColumns()).filter((c) => c.table === table);
  // Composite keys first: a single-column key on a shared column is then
  // satisfied through the composite parent, whose own key points at a real row.
  const keys = (await readForeignKeys())
    .filter((k) => k.table === table)
    .sort((a, b) => b.columns.length - a.columns.length);
  const used = new Set<string>();
  const joins: string[] = [];
  const values = new Map<string, string>();
  keys.forEach((key, n) => {
    if (key.columns.some((c) => used.has(c) || overrides[c])) {
      // A key sharing a column with an earlier key: leave its own nullable
      // columns empty so the pair cannot point at a missing parent.
      for (const c of key.columns) {
        const own = columns.find((column) => column.name === c);
        if (own && !own.notNull && !used.has(c) && !overrides[c]) {
          used.add(c);
          values.set(c, "NULL");
        }
      }
      return;
    }
    const alias = `p${n}`;
    const parentCols = key.parentColumns.map((c) => `"${c}"`).join(", ");
    joins.push(
      `LEFT JOIN (SELECT ${parentCols}, row_number() OVER (ORDER BY ctid) AS rn FROM "${key.parent}") ${alias}
         ON ${alias}.rn = ((g.i - 1) % NULLIF((SELECT count(*) FROM "${key.parent}"), 0)) + 1`,
    );
    key.columns.forEach((c, k) => {
      used.add(c);
      values.set(c, `${alias}."${key.parentColumns[k]}"`);
    });
  });
  const insertColumns: string[] = [];
  const expressions: string[] = [];
  for (const column of columns) {
    if (column.generated) continue;
    const override = overrides[column.name];
    if (!override && column.hasDefault) continue;
    insertColumns.push(`"${column.name}"`);
    expressions.push(
      override ?? values.get(column.name) ?? valueFor(column, tag),
    );
  }
  const start =
    tag === "fill" ? 1 : 1_000_000 + Math.floor(Math.random() * 1_000_000);
  const sql = `INSERT INTO "${table}" (${insertColumns.join(", ")})
    SELECT ${expressions.join(", ")} FROM generate_series(${start}, ${start + count - 1}) AS g(i) ${joins.join(" ")}
    RETURNING ${await rowKey(table)} AS id`;
  try {
    const result = await db.query(sql);
    return result.rows.map((r) => r.id as string);
  } catch (error) {
    throw new Error(
      `fill of ${table} failed: ${error instanceof Error ? error.message : error}`,
    );
  }
}

function valueFor(column: Column, tag: string) {
  const text = `'${tag}-${column.name}-' || g.i`;
  const cast = `::${column.format}`;
  if (column.typeKind === "e") {
    return `(enum_range(NULL${cast}))[1 + (g.i % cardinality(enum_range(NULL${cast})))]`;
  }
  if (column.typeKind === "b" && column.typeName.startsWith("_"))
    return `'{}'${cast}`;
  switch (column.typeName) {
    case "text":
    case "citext":
      return `${text}${cast}`;
    case "varchar":
      return column.modifier > 4
        ? `left(${text}, ${column.modifier - 4})`
        : text;
    case "int2":
      return "((g.i % 20000) + 1)::int2";
    case "int4":
    case "int8":
    case "float4":
    case "float8":
      return `g.i${cast}`;
    case "numeric":
      return `(g.i % 9)${cast}`;
    case "bool":
      return "(g.i % 2 = 0)";
    case "timestamp":
    case "timestamptz":
      return `('2026-01-01'::timestamp + g.i * interval '1 minute')${cast}`;
    case "date":
      return `('2026-01-01'::date + (g.i % 300)::int)`;
    case "json":
    case "jsonb":
      return `jsonb_build_object('n', g.i)${cast}`;
    case "uuid":
      return `md5('${tag}' || g.i)::uuid`;
    case "bytea":
      return `decode(md5(g.i::text), 'hex')`;
    case "interval":
      return `interval '1 hour'`;
    default:
      throw new Error(
        `no value for column ${column.table}.${column.name} of type ${column.format}`,
      );
  }
}

async function readColumns() {
  const { rows } = await db.query(
    `SELECT c.relname AS "table", a.attname AS name, t.typname AS "typeName", t.typtype AS "typeKind",
            format_type(a.atttypid, a.atttypmod) AS format, a.atttypmod AS modifier,
            a.attnotnull AS "notNull", a.atthasdef AS "hasDefault", a.attgenerated <> '' AS generated
       FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_type t ON t.oid = a.atttypid
      WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r' AND a.attnum > 0 AND NOT a.attisdropped
        AND c.relname <> '_prisma_migrations'
      ORDER BY c.relname, a.attnum`,
  );
  return rows as Column[];
}

async function readForeignKeys() {
  const { rows } = await db.query(
    `SELECT c.relname AS "table", p.relname AS parent,
            (SELECT array_agg(a.attname::text ORDER BY k2.ord) FROM unnest(k.conkey) WITH ORDINALITY AS k2(num, ord)
               JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = k2.num) AS columns,
            (SELECT array_agg(a.attname::text ORDER BY k2.ord) FROM unnest(k.confkey) WITH ORDINALITY AS k2(num, ord)
               JOIN pg_attribute a ON a.attrelid = k.confrelid AND a.attnum = k2.num) AS "parentColumns"
       FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid JOIN pg_class p ON p.oid = k.confrelid
      WHERE k.contype = 'f' AND c.relnamespace = 'public'::regnamespace`,
  );
  return rows as ForeignKey[];
}

function fillOrder(tables: string[], keys: ForeignKey[]) {
  const remaining = new Set(tables);
  const order: string[] = [];
  while (remaining.size) {
    const ready = [...remaining].filter((t) =>
      keys.every(
        (k) => k.table !== t || k.parent === t || !remaining.has(k.parent),
      ),
    );
    // A cycle: start with the table that waits for the fewest others.
    const next = ready.length ? ready : [[...remaining].sort()[0]];
    for (const t of next) {
      order.push(t);
      remaining.delete(t);
    }
  }
  return order;
}

// ---------------------------------------------------------------- processes

function childEnv(cwd: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env))
    if (key.startsWith("PREVIEW_")) env[key] = undefined;
  env.DATABASE_URL_UNPOOLED = undefined;
  env.DATABASE_URL = databaseUrl;
  env.DIRECT_URL = databaseUrl;
  // The old version is installed hoisted like the image; the new one is not.
  env.pnpm_config_node_linker = cwd === oldWeb ? "hoisted" : undefined;
  return env;
}

function newWebCommand() {
  return ["migrate", "deploy", "--config", "prisma.test-db.config.ts"];
}

function prismaBin(dir: string) {
  return createRequire(path.join(dir, "package.json")).resolve(
    "prisma/build/index.js",
  );
}

function startPrisma(args: string[], cwd: string) {
  const child = spawn(process.execPath, [prismaBin(cwd), ...args], {
    cwd,
    env: childEnv(cwd),
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  const collect = (chunk: Buffer) => {
    output += chunk.toString();
  };
  child.stdout.on("data", collect);
  child.stderr.on("data", collect);
  const done = new Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
    output: string;
  }>((resolve) => {
    child.on("close", (code, signal) => resolve({ code, signal, output }));
  });
  return { child, done };
}

async function runPrisma(args: string[], cwd: string, show: boolean) {
  const run = startPrisma(args, cwd);
  const result = await run.done;
  if (show || result.code !== 0)
    process.stdout.write(
      `${result.output
        .split("\n")
        .map((l) => `    | ${l}`)
        .join("\n")}\n`,
    );
  return result;
}

function oldMigrate() {
  return oldPrisma(["migrate", "deploy"]).then((r) => {
    if (r.code !== 0) throw new Error("OLD's migrate deploy failed");
  });
}

function oldPrisma(args: string[]) {
  return runPrisma(args, oldWeb, false);
}

function prismaNew(args: string[]) {
  return runPrisma(
    [...args, "--config", "prisma.test-db.config.ts"],
    webDir,
    false,
  ).then((r) => {
    if (r.code !== 0) throw new Error(`prisma ${args.join(" ")} failed`);
  });
}

async function newMigrate(mustPass = true) {
  const result = await runPrisma(newWebCommand(), webDir, false);
  if (mustPass && result.code !== 0)
    throw new Error("new migrate deploy failed");
  return result;
}

async function oldClient(ids?: Record<string, string[]>) {
  const tsx = path.join(
    path.dirname(
      createRequire(path.join(oldWeb, "package.json")).resolve(
        "tsx/package.json",
      ),
    ),
    "dist/cli.mjs",
  );
  const script = path.join(webDir, "scripts/release-rehearsal-old-client.ts");
  const args = ["read"];
  let dir = "";
  if (ids) {
    dir = mkdtempSync(path.join(tmpdir(), "release-rehearsal-"));
    const file = path.join(dir, "ids.json");
    writeFileSync(file, JSON.stringify(ids));
    args.splice(0, 1, "way-back", file);
  }
  const run = spawnSync(process.execPath, [tsx, script, ...args], {
    cwd: oldWeb,
    env: childEnv(oldWeb),
    encoding: "utf8",
  });
  process.stdout.write(
    `${`${run.stdout}${run.stderr}`
      .split("\n")
      .filter(Boolean)
      .map((l) => `    | ${l}`)
      .join("\n")}\n`,
  );
  if (dir) rmSync(dir, { recursive: true, force: true });
  if (run.status !== 0)
    throw new Error("OLD's Prisma client failed on this database");
}

async function runOldDatabaseTests(label: string) {
  const dir = mkdtempSync(path.join(tmpdir(), "release-rehearsal-"));
  const report = path.join(dir, "report.json");
  const env = {
    ...childEnv(oldWeb),
    AUTH_SECRET: "secret",
    GOOGLE_CLIENT_ID: "client_id",
    GOOGLE_CLIENT_SECRET: "client_secret",
    MICROSOFT_CLIENT_ID: "client_id",
    MICROSOFT_CLIENT_SECRET: "client_secret",
    GOOGLE_PUBSUB_TOPIC_NAME: "topic",
    EMAIL_ENCRYPT_SECRET: "secret",
    EMAIL_ENCRYPT_SALT: "salt",
    INTERNAL_API_KEY: "secret",
    NEXT_PUBLIC_BASE_URL: "http://localhost:3000",
  };
  console.log(`\n== OLD's database tests on the ${label}`);
  const run = spawnSync(
    "pnpm",
    [
      "run",
      "test-db",
      "--no-file-parallelism",
      "--maxWorkers=4",
      "--reporter=default",
      "--reporter=json",
      `--outputFile.json=${report}`,
    ],
    { cwd: oldWeb, env, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 },
  );
  console.log(run.stdout.split("\n").slice(-12).join("\n"));
  if (!existsSync(report))
    throw new Error(
      `OLD's database tests wrote no report:\n${run.stderr.slice(-2000)}`,
    );
  const json = JSON.parse(readFileSync(report, "utf8"));
  rmSync(dir, { recursive: true, force: true });
  const failed = new Set<string>();
  for (const file of json.testResults) {
    if (file.status === "failed" && !file.assertionResults.length)
      failed.add(`${path.basename(file.name)} (file)`);
    for (const test of file.assertionResults) {
      if (test.status === "failed")
        failed.add(`${path.basename(file.name)} > ${test.fullName}`);
    }
  }
  console.log(
    `${label}: ${json.numPassedTests} passed, ${json.numFailedTests} failed, ${json.numPendingTests} skipped`,
  );
  return failed;
}

// ---------------------------------------------------------------- helpers

function firstNewMigrationTouching(table: string) {
  const found = newMigrations().find(({ sql }) => sql.includes(`"${table}"`));
  if (!found) throw new Error(`found no new migration that touches "${table}"`);
  return found.name;
}

function concurrentMigrations() {
  const found: { name: string; table: string }[] = [];
  for (const { name, sql } of newMigrations()) {
    const match = sql.match(
      /CREATE\s+(?:UNIQUE\s+)?INDEX\s+CONCURRENTLY[^;]*?\sON\s+"([^"]+)"/i,
    );
    if (match) found.push({ name, table: match[1] });
  }
  if (!found.length)
    throw new Error("found no new migration with CONCURRENTLY");
  return found;
}

function newMigrations() {
  const dir = path.join(webDir, "prisma/migrations");
  const oldNames = new Set(readdirSync(path.join(oldWeb, "prisma/migrations")));
  return readdirSync(dir)
    .sort()
    .filter(
      (name) =>
        !oldNames.has(name) &&
        existsSync(path.join(dir, name, "migration.sql")),
    )
    .map((name) => ({
      name,
      sql: readFileSync(path.join(dir, name, "migration.sql"), "utf8"),
    }));
}

function docSql(name: string) {
  const text = readFileSync(docsPath, "utf8");
  const match = text.match(
    new RegExp(`<!-- sql:${name} -->\\s*\`\`\`sql\\n([\\s\\S]*?)\`\`\``),
  );
  if (!match)
    throw new Error(`docs/release-1.md has no <!-- sql:${name} --> block`);
  return match[1].trim().replace(/;$/, "");
}

function childPids(pid: number) {
  const run = spawnSync("pgrep", ["-P", String(pid)], { encoding: "utf8" });
  return run.stdout.split("\n").filter(Boolean).map(Number);
}

function isAlive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitUntil(check: () => Promise<boolean> | boolean, ms: number) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return;
    await sleep(500);
  }
  throw new Error(`timed out after ${ms / 1000} s`);
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
