// Runs with the working directory set to the OLD worktree's apps/web. It loads
// OLD's own generated Prisma client and uses it the way the old version would.
import { createRequire } from "node:module";
import path from "node:path";

const webDir = process.cwd();
const require = createRequire(path.join(webDir, "package.json"));
const { PrismaPg } = require("@prisma/adapter-pg");
const { PrismaClient, Prisma } = await import(
  path.join(webDir, "generated/prisma/client.ts")
);

const client = new PrismaClient({
  adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }),
});

const stamp = `old-client-${Date.now()}`;

const models = Object.values(Prisma.ModelName) as string[];
for (const model of models) {
  const delegate = client[model.charAt(0).toLowerCase() + model.slice(1)];
  await delegate.findMany({ take: 3 });
}
console.log(`old client read ${models.length} tables`);

const user = await client.user.create({ data: { email: `${stamp}@example.test` } });
const account = await client.account.create({
  data: {
    userId: user.id,
    provider: "google",
    providerAccountId: stamp,
    type: "oauth",
  },
});
const emailAccount = await client.emailAccount.create({
  data: { email: `${stamp}-box@example.test`, userId: user.id, accountId: account.id },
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
console.log("old client added User, EmailAccount, Rule, ExecutedRule, ScheduledEmail, Chat");
await client.$disconnect();
