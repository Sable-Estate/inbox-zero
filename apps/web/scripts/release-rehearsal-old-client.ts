// Runs with the working directory set to the OLD worktree's apps/web. It loads
// OLD's own generated Prisma client and uses it the way the old version would.
//
//   read             reads every row of every table OLD knows, in a read-only
//                    session, so the row counts of later checks stay intact
//   way-back <json>  reads every table, reads each added row by id (JSON:
//                    { table: [ids] }), then adds the rows the old version writes
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import path from "node:path";

// biome-ignore lint/suspicious/noExplicitAny: OLD's generated client is loaded at run time
let client: any;

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

async function main() {
  const [mode, idsFile] = process.argv.slice(2);
  if (mode !== "read" && !(mode === "way-back" && idsFile)) {
    throw new Error(
      "usage: release-rehearsal-old-client <read|way-back <ids.json>>",
    );
  }

  const webDir = process.cwd();
  const require = createRequire(path.join(webDir, "package.json"));
  const { PrismaPg } = require("@prisma/adapter-pg");
  const { PrismaClient, Prisma } = await import(
    path.join(webDir, "generated/prisma/client.ts")
  );

  client = new PrismaClient({
    adapter: new PrismaPg({
      connectionString: process.env.DATABASE_URL,
      ...(mode === "read" && {
        options: "-c default_transaction_read_only=on",
      }),
    }),
  });
  const delegateOf = (model: string) =>
    client[model.charAt(0).toLowerCase() + model.slice(1)];

  const models = Object.values(Prisma.ModelName) as string[];
  let rows = 0;
  for (const model of models)
    rows += (await delegateOf(model).findMany()).length;
  console.log(`old client read ${models.length} tables, ${rows} rows`);

  if (mode === "way-back") {
    const ids: Record<string, string[]> = JSON.parse(
      readFileSync(idsFile, "utf8"),
    );
    for (const [table, list] of Object.entries(ids)) {
      if (!models.includes(table)) {
        console.log(
          `old client does not know ${table}: ${list.length} row(s) not read`,
        );
        continue;
      }
      const found = await delegateOf(table).findMany({
        where: { id: { in: list } },
      });
      if (found.length !== list.length) {
        throw new Error(
          `old client read ${found.length} of ${list.length} added ${table} rows`,
        );
      }
      console.log(
        `old client read every added ${table} row by id (${list.length})`,
      );
    }
    await addRows();
  }
  await client.$disconnect();
}

async function addRows() {
  const stamp = `old-client-${Date.now()}`;
  const user = await client.user.create({
    data: { email: `${stamp}@example.test` },
  });
  const account = await client.account.create({
    data: {
      userId: user.id,
      provider: "google",
      providerAccountId: stamp,
      type: "oauth",
    },
  });
  const emailAccount = await client.emailAccount.create({
    data: {
      email: `${stamp}-box@example.test`,
      userId: user.id,
      accountId: account.id,
    },
  });
  const rule = await client.rule.create({
    data: { name: stamp, emailAccountId: emailAccount.id },
  });
  await client.executedRule.create({
    data: {
      threadId: stamp,
      messageId: stamp,
      status: "APPLIED",
      automated: true,
      emailAccountId: emailAccount.id,
      ruleId: rule.id,
    },
  });
  await client.scheduledEmail.create({
    data: {
      emailAccountId: emailAccount.id,
      clientMutationId: stamp,
      payloadHash: stamp,
      payload: {},
      sendAt: new Date(Date.now() + 3_600_000),
    },
  });
  await client.chat.create({ data: { emailAccountId: emailAccount.id } });
  console.log(
    "old client added User, EmailAccount, Rule, ExecutedRule, ScheduledEmail, Chat",
  );
}
