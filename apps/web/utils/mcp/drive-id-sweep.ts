import { checkDriveAccountMatch } from "@/utils/mcp/drive-link";
import { driveEmailFor, pdsCall, type PdsConfig } from "@/utils/mcp/pds";
import prisma from "@/utils/prisma";

/** Returns null when the drive id was stored (or would be, on a dry run), else the reason it was listed. */
export async function tryStoreDriveId({
  person,
  adminConfig,
  held,
  apply,
  fetchFn = fetch,
}: {
  person: { id: string; emailAccounts: { email: string }[] };
  adminConfig: PdsConfig;
  held: Set<string | null>;
  apply: boolean;
  fetchFn?: typeof fetch;
}) {
  if (person.emailAccounts.length !== 1) return "not exactly one mailbox";
  const driveEmail = driveEmailFor(person.emailAccounts[0].email);
  const found = await pdsCall<{
    items?: { user_id: string; email?: string }[];
  }>(adminConfig, "/v2/user/search", { email: driveEmail, limit: 10 }, fetchFn);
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
