import { randomUUID } from "node:crypto";
import { Prisma } from "@/generated/prisma/client";
import { env } from "@/env";
import prisma from "@/utils/prisma";
import type { EngineSource } from "@/utils/engine/types";
import { cancelHeldLetters } from "@/utils/workflows/runner/held-letters";

const HEALTH_INTERVAL_MS = 60 * 60 * 1000;

// What exists on our side right now, per kind of source: the row it lives on,
// the person it belongs to and a hash of the provider's account id. The one
// place that decides "is this link still the same account".
const hash = (value: string) =>
  `encode(sha256(convert_to(${value}, 'UTF8')), 'hex')`;

export function liveSourcesSql() {
  const slackWorkspaces = (env.ENGINE_SLACK_WORKSPACES ?? "")
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean);

  return Prisma.sql`
    SELECT CASE a.provider WHEN 'google' THEN 'gmail' WHEN 'imap' THEN 'imap_mail' ELSE 'microsoft_mail' END AS source,
      ea.id AS row_id, ea."userId" AS user_id,
      ${Prisma.raw(hash(`'mail:' || a."providerAccountId"`))} AS account_hash,
      a."disconnectedAt" IS NOT NULL AS signed_out
    FROM "EmailAccount" ea JOIN "Account" a ON a.id = ea."accountId"
    UNION ALL
    SELECT CASE dc.provider WHEN 'google' THEN 'google_drive' ELSE 'onedrive' END,
      dc.id, ea."userId", ${Prisma.raw(hash(`'drive:' || dc.provider || ':' || lower(dc.email)`))}, false
    FROM "DriveConnection" dc JOIN "EmailAccount" ea ON ea.id = dc."emailAccountId"
    WHERE dc."isConnected"
    UNION ALL
    SELECT sc.provider::text, sc.id, ea."userId",
      ${Prisma.raw(hash(`'storage:' || coalesce(sc."providerAccountId", lower(sc.email))`))}, false
    FROM "StorageConnection" sc JOIN "EmailAccount" ea ON ea.id = sc."emailAccountId"
    WHERE sc."isConnected"
    UNION ALL
    SELECT CASE cc.provider WHEN 'SLACK' THEN 'slack' ELSE 'teams' END, cc.id, ea."userId",
      ${Prisma.raw(hash(`'chat:' || cc."workspaceId" || ':' || coalesce(cc."providerUserId", '')`))}, false
    FROM "ChatReadConnection" cc JOIN "EmailAccount" ea ON ea.id = cc."emailAccountId"
    WHERE cc."isConnected"
      AND (cc.provider <> 'SLACK' OR cc."workspaceId" = ANY(${slackWorkspaces}::text[]))
    UNION ALL
    SELECT 'calendar', cal.id, ea."userId",
      ${Prisma.raw(hash(`'calendar:' || cal.provider || ':' || lower(cal.email)`))}, NOT cal."isConnected"
    FROM "CalendarConnection" cal JOIN "EmailAccount" ea ON ea.id = cal."emailAccountId"
    UNION ALL
    SELECT DISTINCT 'raven_drive', ea.id, ea."userId", ${Prisma.raw(hash(`'raven:' || ea.id`))}, false
    FROM "StorageSyncState" s JOIN "EmailAccount" ea ON ea.id = s."emailAccountId"
    WHERE s.source = 'raven_drive'
  `;
}

// The organization a person's mailbox belongs to; the earliest membership wins.
export const PERSON_ORG_SQL = Prisma.sql`
  SELECT DISTINCT ON (ea."userId") ea."userId" AS user_id, m."organizationId" AS org_id
  FROM "Member" m JOIN "EmailAccount" ea ON ea.id = m."emailAccountId"
  ORDER BY ea."userId", m."createdAt"
`;

type LiveSource = {
  user_id: string;
  account_hash: string;
  signed_out: boolean;
};

export type EngineLink = {
  personId: string;
  orgId: string;
  userId: string;
  connectionId: string;
  epoch: string;
  source: EngineSource;
};

// The identity for one linked source, created when first needed. Returns null
// when that source does not exist (any more) on our side.
export async function ensureEngineConnection({
  source,
  sourceRowId,
  now = new Date(),
}: {
  source: EngineSource;
  sourceRowId: string;
  now?: Date;
}): Promise<EngineLink | null> {
  const [live] = await prisma.$queryRaw<LiveSource[]>`
    SELECT user_id, account_hash, signed_out FROM (${liveSourcesSql()}) live
    WHERE source = ${source} AND row_id = ${sourceRowId}`;
  if (!live) return null;

  const person = await ensurePerson(live.user_id, now);
  let connection = await prisma.engineConnection.findFirst({
    where: { source, sourceRowId, retiredAt: null },
  });
  // Same row but another provider account: never reuse the old identity.
  if (connection && connection.accountHash !== live.account_hash) {
    await retireConnection(connection.id, now);
    connection = null;
  }
  connection ??= await createConnection({
    personId: person.id,
    source,
    sourceRowId,
    accountHash: live.account_hash,
    signedOut: live.signed_out,
    now,
  });
  return {
    personId: person.id,
    orgId: person.orgId,
    userId: person.userId,
    connectionId: connection.id,
    epoch: connection.epoch,
    source,
  };
}

export async function ensurePerson(userId: string, now: Date) {
  const existing = await prisma.enginePerson.findFirst({
    where: { userId, retiredAt: null },
  });
  if (existing) return existing;

  const [org] = await prisma.$queryRaw<{ org_id: string }[]>`
    SELECT org_id FROM (${PERSON_ORG_SQL}) o WHERE user_id = ${userId}`;
  try {
    return await prisma.enginePerson.create({
      data: {
        id: randomUUID(),
        userId,
        orgId: org?.org_id ?? `private-${randomUUID()}`,
        nextHealthAt: new Date(now.getTime() + HEALTH_INTERVAL_MS),
      },
    });
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
    return await prisma.enginePerson.findFirstOrThrow({
      where: { userId, retiredAt: null },
    });
  }
}

async function createConnection({
  personId,
  source,
  sourceRowId,
  accountHash,
  signedOut,
  now,
}: {
  personId: string;
  source: string;
  sourceRowId: string;
  accountHash: string;
  signedOut: boolean;
  now: Date;
}) {
  try {
    return await prisma.engineConnection.create({
      data: {
        id: randomUUID(),
        personId,
        source,
        sourceRowId,
        accountHash,
        epoch: randomUUID(),
        signedOut,
        nextFullListAt: now,
      },
    });
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
    return await prisma.engineConnection.findFirstOrThrow({
      where: { source, sourceRowId, retiredAt: null },
    });
  }
}

// Only the mail link of a mailbox holds letters; other links (drive, calendar)
// share the row id of the mailbox.
export function isMailLink(source: string) {
  return (
    source === "gmail" || source === "microsoft_mail" || source === "imap_mail"
  );
}

// Marks the identity retired, drops its unsent bodies and queues the removal,
// together. The rows stay until the engine has confirmed the removal.
// Returns how many held letters could not be taken back.
export async function retireConnection(
  connectionId: string,
  now = new Date(),
): Promise<number> {
  const connection = await prisma.engineConnection.findFirst({
    where: { id: connectionId, retiredAt: null },
  });
  if (!connection) return 0;
  let notTaken = 0;
  if (isMailLink(connection.source)) {
    notTaken = await cancelHeldLetters({
      personId: connection.personId,
      mailboxIds: [connection.sourceRowId],
    });
  }
  await prisma.$transaction([
    prisma.engineConnection.updateMany({
      where: { id: connectionId, retiredAt: null },
      data: { retiredAt: now },
    }),
    prisma.engineOutbox.deleteMany({ where: { connectionId } }),
    prisma.engineTagChange.deleteMany({ where: { connectionId } }),
    prisma.engineAddressBook.deleteMany({ where: { connectionId } }),
    prisma.engineBookSync.deleteMany({ where: { connectionId } }),
    prisma.engineContactLinkRead.deleteMany({ where: { connectionId } }),
    prisma.engineListItem.deleteMany({ where: { connectionId } }),
    prisma.engineMailItem.deleteMany({ where: { connectionId } }),
    prisma.engineMailReader.deleteMany({ where: { connectionId } }),
    prisma.engineOutbox.create({
      data: {
        personId: connection.personId,
        connectionId,
        kind: "remove_connection",
        nextTryAt: now,
      },
    }),
  ]);
  return notTaken;
}

// "remove_person" erases the person and all they shared (a deleted user);
// "person_left" only ends their index and memberships, shared copies stay.
export function personRetirementOperations(
  personId: string,
  now: Date,
  kind: "remove_person" | "person_left",
) {
  return [
    prisma.enginePerson.updateMany({
      where: { id: personId, retiredAt: null },
      data: { retiredAt: now },
    }),
    prisma.engineConnection.updateMany({
      where: { personId, retiredAt: null },
      data: { retiredAt: now },
    }),
    prisma.engineOutbox.deleteMany({ where: { personId } }),
    prisma.engineTagChange.deleteMany({ where: { personId } }),
    prisma.engineAddressBook.deleteMany({
      where: { connection: { personId } },
    }),
    prisma.engineBookSync.deleteMany({ where: { connection: { personId } } }),
    prisma.engineContactLinkRead.deleteMany({
      where: { connection: { personId } },
    }),
    prisma.engineListItem.deleteMany({ where: { connection: { personId } } }),
    prisma.engineMailItem.deleteMany({ where: { connection: { personId } } }),
    prisma.engineMailReader.deleteMany({ where: { connection: { personId } } }),
    prisma.engineOutbox.create({
      data: { personId, kind, nextTryAt: now },
    }),
  ];
}

export async function retirePerson(
  personId: string,
  now = new Date(),
  kind: "remove_person" | "person_left" = "remove_person",
): Promise<number> {
  const notTaken = await cancelHeldLetters({ personId });
  await prisma.$transaction(personRetirementOperations(personId, now, kind));
  return notTaken;
}

export function isUniqueViolation(error: unknown) {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === "P2002"
  );
}
