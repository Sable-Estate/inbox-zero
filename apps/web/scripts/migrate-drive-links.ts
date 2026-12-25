// Two sweeps for existing people, both dry runs unless --apply is given.
//  1. Mailbox addresses stored in mixed case are changed to lower case, except
//     where a lower-case row already exists (those are listed, not changed).
//  2. A person with exactly one linked mailbox and exactly one Raven Drive
//     account at that address gets the drive user id stored. Anyone with no
//     match, several matches, or a match that fails the same check the running
//     app makes (address verified for the person, drive account not held by
//     someone else, address not another person's sign-in address or only
//     mailbox) is listed with the reason, not stored.
//
// A dry run still searches Raven Drive by address with the admin key; it only
// skips the database writes.
//
// Run with: `pnpm --filter inbox-zero-ai exec tsx scripts/migrate-drive-links.ts`
// Apply changes with: `pnpm --filter inbox-zero-ai exec tsx scripts/migrate-drive-links.ts --apply`

import "dotenv/config";
import prisma from "@/utils/prisma";
import { checkDriveAccountMatch } from "@/utils/mcp/drive-link";
import { driveEmailFor, getPdsConfig, pdsCall } from "@/utils/mcp/pds";

async function main() {
  const apply = process.argv.includes("--apply");
  await lowerCaseAddresses(apply);
  await storeDriveIds(apply);
}

async function lowerCaseAddresses(apply: boolean) {
  const accounts = await prisma.emailAccount.findMany({
    select: { id: true, email: true },
  });
  const taken = new Set(accounts.map((account) => account.email));
  const stats = { mixedCase: 0, changed: 0, collisions: 0 };
  for (const account of accounts) {
    const lower = account.email.toLowerCase();
    if (lower === account.email) continue;
    stats.mixedCase++;
    if (taken.has(lower)) {
      stats.collisions++;
      console.log(
        `COLLISION emailAccount ${account.id}: a lower-case row exists`,
      );
      continue;
    }
    taken.add(lower);
    if (apply)
      await prisma.emailAccount.update({
        where: { id: account.id },
        data: { email: lower },
      });
    stats.changed++;
  }
  console.log("addresses", { apply, ...stats });
}

async function storeDriveIds(apply: boolean) {
  const config = getPdsConfig();
  if (!config?.accessKeyId || !config.accessKeySecret) {
    console.log("drive ids skipped: the Raven Drive admin key is not set up");
    return;
  }
  const adminConfig = { ...config, apiKey: undefined };
  const people = await prisma.user.findMany({
    where: { pdsUserId: null, emailAccounts: { some: {} } },
    select: { id: true, emailAccounts: { select: { email: true } } },
  });
  const held = new Set(
    (
      await prisma.user.findMany({
        where: { pdsUserId: { not: null } },
        select: { pdsUserId: true },
      })
    ).map((user) => user.pdsUserId),
  );
  const stats = { people: people.length, stored: 0, listed: 0 };
  for (const person of people) {
    const reason = await tryStore({ person, adminConfig, held, apply });
    if (reason) {
      stats.listed++;
      console.log(`LISTED user ${person.id}: ${reason}`);
    } else stats.stored++;
  }
  console.log("drive ids", { apply, ...stats });
}

async function tryStore({
  person,
  adminConfig,
  held,
  apply,
}: {
  person: { id: string; emailAccounts: { email: string }[] };
  adminConfig: NonNullable<ReturnType<typeof getPdsConfig>>;
  held: Set<string | null>;
  apply: boolean;
}) {
  if (person.emailAccounts.length !== 1) return "not exactly one mailbox";
  const driveEmail = driveEmailFor(person.emailAccounts[0].email);
  const found = await pdsCall<{
    items?: { user_id: string; email?: string }[];
  }>(adminConfig, "/v2/user/search", { email: driveEmail, limit: 10 }, fetch);
  const matches = (found.items ?? []).filter(
    (item) => item.email?.trim().toLowerCase() === driveEmail,
  );
  if (matches.length !== 1) return `${matches.length} drive accounts match`;
  const pdsUserId = matches[0].user_id;
  if (held.has(pdsUserId)) return "that drive belongs to someone else";
  const match = await checkDriveAccountMatch({
    userId: person.id,
    email: person.emailAccounts[0].email,
    pdsUserId,
  });
  if (!match.ok) return match.reason;
  held.add(pdsUserId);
  if (apply)
    await prisma.user.update({
      where: { id: person.id },
      data: { pdsUserId },
    });
  return null;
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
