import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Client } from "pg";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import prisma from "@/utils/prisma";
import {
  createSentMessageOpenToken,
  recordSentMessageOpen,
} from "@/utils/email/sent-message-open/sent-message-open.server";

vi.mock("server-only", () => ({}));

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

    it("only adds empty columns and leaves old rows as they are", async () => {
      await migrate();

      const rows = await client.query(
        'SELECT "id", "firstOpenedAt" IS NOT NULL AS opened, "openCount", "autoLoadedAt", "sentAt" FROM "SentMessageOpen" ORDER BY "id"',
      );
      expect(rows.rows).toEqual([
        {
          id: "opened",
          opened: true,
          openCount: 3,
          autoLoadedAt: null,
          sentAt: null,
        },
        {
          id: "unopened",
          opened: false,
          openCount: 0,
          autoLoadedAt: null,
          sentAt: null,
        },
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

// Needs the database with all migrations applied (see __tests__/db/README.md).
describe.skipIf(!process.env.RUN_DB_TESTS)(
  "recordSentMessageOpen (real database)",
  { timeout: 30_000 },
  () => {
    const email = "open-record@example.com";
    const SECOND = 1000;
    const PERSON = "Mozilla/5.0 (X11) Browser/1.0";
    let emailAccountId: string;

    beforeEach(async () => {
      await prisma.user.deleteMany({ where: { email } });
      const user = await prisma.user.create({ data: { email } });
      const account = await prisma.account.create({
        data: {
          userId: user.id,
          provider: "google",
          providerAccountId: `provider-${email}`,
          type: "oauth",
        },
      });
      const emailAccount = await prisma.emailAccount.create({
        data: { accountId: account.id, email, userId: user.id },
      });
      emailAccountId = emailAccount.id;
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    afterAll(async () => {
      await prisma.user.deleteMany({ where: { email } });
    });

    it("keeps a machine load apart from a person's open, and the first machine load stays", async () => {
      const { token, sentAt } = await seedRow({ sentSecondsAgo: 1 });
      const first = new Date(sentAt.getTime() + SECOND);

      await recordSentMessageOpen(token, load("GET", PERSON, first));
      await recordSentMessageOpen(
        token,
        load("GET", PERSON, new Date(first.getTime() + SECOND)),
      );

      expect(await readRow(token)).toMatchObject({
        autoLoadedAt: first,
        firstOpenedAt: null,
        openCount: 0,
      });
    });

    it("counts a load after the scan window as a person's, then leaves it alone on a later machine load", async () => {
      const { token, sentAt } = await seedRow({ sentSecondsAgo: 60 });
      const opened = new Date(sentAt.getTime() + 30 * SECOND);

      await recordSentMessageOpen(token, load("GET", PERSON, opened));
      await recordSentMessageOpen(
        token,
        load("GET", "Mozilla/5.0", new Date(opened.getTime() + SECOND)),
      );

      expect(await readRow(token)).toMatchObject({
        firstOpenedAt: opened,
        lastOpenedAt: opened,
        openCount: 1,
        autoLoadedAt: null,
      });
    });

    it("counts a scanner after a slow send as a machine, from the sent time", async () => {
      const { token, createdAt } = await seedRow({
        sentSecondsAgo: 0,
        createdSecondsBeforeSent: 6,
      });
      const row = await readRow(token);
      const scan = new Date(row.sentAt!.getTime() + SECOND);
      expect(scan.getTime() - createdAt.getTime()).toBeGreaterThan(5 * SECOND);

      await recordSentMessageOpen(token, load("GET", PERSON, scan));

      expect(await readRow(token)).toMatchObject({
        autoLoadedAt: scan,
        firstOpenedAt: null,
      });
    });

    it("counts a load while the sent time is empty as a machine, and after 2 minutes as a person's", async () => {
      const { token, createdAt } = await seedRow({ sentSecondsAgo: null });
      const early = new Date(createdAt.getTime() + 10 * SECOND);
      const late = new Date(createdAt.getTime() + 120 * SECOND);

      await recordSentMessageOpen(token, load("GET", PERSON, early));
      expect(await readRow(token)).toMatchObject({
        autoLoadedAt: early,
        firstOpenedAt: null,
      });

      await recordSentMessageOpen(token, load("GET", PERSON, late));
      expect(await readRow(token)).toMatchObject({
        firstOpenedAt: late,
        openCount: 1,
      });
    });

    it("ignores a signed token with no row and logs nothing", async () => {
      const logged = [
        vi.spyOn(console, "log").mockImplementation(() => {}),
        vi.spyOn(console, "info").mockImplementation(() => {}),
        vi.spyOn(console, "warn").mockImplementation(() => {}),
        vi.spyOn(console, "error").mockImplementation(() => {}),
      ];

      await recordSentMessageOpen(
        createSentMessageOpenToken("account-1"),
        load("GET", PERSON, new Date()),
      );
      await recordSentMessageOpen(
        createSentMessageOpenToken("account-1"),
        load("HEAD", PERSON, new Date()),
      );

      for (const spy of logged) expect(spy).not.toHaveBeenCalled();
      expect(
        await prisma.sentMessageOpen.count({ where: { emailAccountId } }),
      ).toBe(0);
    });

    async function seedRow({
      sentSecondsAgo,
      createdSecondsBeforeSent = 0,
    }: {
      sentSecondsAgo: number | null;
      createdSecondsBeforeSent?: number;
    }) {
      const token = createSentMessageOpenToken("account-1");
      const sentAt = new Date(Date.now() - (sentSecondsAgo ?? 0) * SECOND);
      const createdAt = new Date(
        (sentSecondsAgo === null ? Date.now() : sentAt.getTime()) -
          createdSecondsBeforeSent * SECOND,
      );
      await prisma.sentMessageOpen.create({
        data: {
          token,
          emailAccountId,
          createdAt,
          sentAt: sentSecondsAgo === null ? null : sentAt,
        },
      });
      return { token, sentAt, createdAt };
    }

    function readRow(token: string) {
      return prisma.sentMessageOpen.findUniqueOrThrow({ where: { token } });
    }

    function load(method: string, userAgent: string, loadedAt: Date) {
      return { method, userAgent, loadedAt };
    }
  },
);
