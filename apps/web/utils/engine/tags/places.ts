import prisma from "@/utils/prisma";
import { liveSourcesSql } from "@/utils/engine/identity";
import type { EngineClaimSubject } from "@/utils/engine/claim";
import { placeKey, type TagPlace } from "@/utils/engine/tags/place-types";
import type { EngineSource } from "@/utils/engine/types";

export type TagTarget = {
  connectionId: string;
  source: EngineSource;
  refKind: "item" | "thread";
  ref: string;
};

export type ResolvedPlaces = {
  subject: EngineClaimSubject;
  // Every place of the call with the engine places that stand for it. A place
  // with no target cannot carry a tag (no feed, or the link is gone).
  targets: Map<string, TagTarget[]>;
};

type ActiveConnection = {
  id: string;
  source: EngineSource;
  sourceRowId: string;
};

// A link the engine has read from: asking it about a link it has not indexed
// yet only returns an empty answer.
export const isIndexed = {
  OR: [
    { lastFullListAt: { not: null } },
    { mailItems: { some: { version: { not: null } } } },
  ],
};

// Only the signed-in person, only links that still exist on our side (the
// same test as the search): a place of another person simply has no target.
export async function resolvePlaces(
  userId: string,
  places: TagPlace[],
): Promise<ResolvedPlaces | null> {
  const person = await prisma.enginePerson.findFirst({
    where: { userId, retiredAt: null },
  });
  if (!person) return null;
  const connections = await activeConnections(userId, person.id);
  const byLink = new Map(
    connections.map((c) => [`${c.source}|${c.sourceRowId}`, c]),
  );
  const targets = new Map<string, TagTarget[]>();

  const emailPlaces = places.filter((p) => p.kind === "email");
  if (emailPlaces.length) {
    const accounts = await prisma.emailAccount.findMany({
      where: {
        userId,
        id: { in: [...new Set(emailPlaces.map((p) => p.emailAccountId))] },
      },
      select: { id: true, account: { select: { provider: true } } },
    });
    const sourceOf = new Map(
      accounts.map((a) => [
        a.id,
        (a.account.provider === "google"
          ? "gmail"
          : "microsoft_mail") as EngineSource,
      ]),
    );
    for (const place of emailPlaces) {
      const source = sourceOf.get(place.emailAccountId);
      const link = source && byLink.get(`${source}|${place.emailAccountId}`);
      targets.set(
        placeKey(place),
        link
          ? [
              {
                connectionId: link.id,
                source: link.source,
                refKind: "thread",
                ref: place.threadId,
              },
            ]
          : [],
      );
    }
  }

  const filePlaces = places.filter((p) => p.kind === "file");
  if (filePlaces.length) {
    const rows = await prisma.storageFile.findMany({
      where: {
        id: { in: filePlaces.map((p) => p.fileId) },
        emailAccount: { userId },
      },
      select: { id: true, source: true, fileId: true },
    });
    // The list shows a file once; every copy the person reaches is one place.
    const copies = rows.length
      ? await prisma.storageFile.findMany({
          where: {
            deletedAt: null,
            emailAccount: { userId },
            OR: rows.map((r) => ({ source: r.source, fileId: r.fileId })),
          },
          select: { source: true, fileId: true, connectionKey: true },
        })
      : [];
    for (const place of filePlaces) {
      const row = rows.find((r) => r.id === place.fileId);
      const found: TagTarget[] = [];
      const seen = new Set<string>();
      for (const copy of copies) {
        if (!row || copy.source !== row.source || copy.fileId !== row.fileId)
          continue;
        const link = fileLink(copy.source, copy.connectionKey);
        const connection = byLink.get(`${link.source}|${link.sourceRowId}`);
        if (!connection || seen.has(connection.id)) continue;
        seen.add(connection.id);
        found.push({
          connectionId: connection.id,
          source: connection.source,
          refKind: "item",
          ref: copy.fileId,
        });
      }
      targets.set(placeKey(place), found);
    }
  }

  const conversationPlaces = places.filter((p) => p.kind === "conversation");
  if (conversationPlaces.length) {
    // Slack and Teams: the conversation is the item, because messages go after
    // 30 days. The engine's connection is the chat link.
    const rows = await prisma.chatReadConversation.findMany({
      where: {
        id: { in: conversationPlaces.map((p) => p.conversationId) },
        connection: { emailAccount: { userId } },
      },
      select: {
        id: true,
        providerConversationId: true,
        connection: { select: { id: true, provider: true } },
      },
    });
    for (const place of conversationPlaces) {
      const row = rows.find((r) => r.id === place.conversationId);
      const link = row
        ? byLink.get(
            `${row.connection.provider === "SLACK" ? "slack" : "teams"}|${row.connection.id}`,
          )
        : undefined;
      targets.set(
        placeKey(place),
        row && link
          ? [
              {
                connectionId: link.id,
                source: link.source,
                refKind: "item",
                ref: `conversation/${row.providerConversationId}`,
              },
            ]
          : [],
      );
    }
  }

  return {
    subject: { personId: person.id, orgId: person.orgId },
    targets,
  };
}

// Google files are `google_drive` in the engine, Microsoft ones `onedrive`;
// Raven Drive's row is the mailbox. Mirrors fileConnectionKey.
function fileLink(source: string, connectionKey: string) {
  if (source === "raven_drive")
    return {
      source: "raven_drive" as const,
      sourceRowId: connectionKey.replace(/^raven:/, ""),
    };
  if (source === "dropbox" || source === "box")
    return {
      source: source as EngineSource,
      sourceRowId: connectionKey.replace(/^storage:/, ""),
    };
  return {
    source: (source === "google" ? "google_drive" : "onedrive") as EngineSource,
    sourceRowId: connectionKey,
  };
}

// The links of the person that still exist on our side (the same test as the
// search): a link that is gone is never reached.
export async function activeConnections(userId: string, personId: string) {
  return await prisma.$queryRaw<ActiveConnection[]>`
    SELECT c.id, c.source, c."sourceRowId" FROM "EngineConnection" c
    WHERE c."personId" = ${personId} AND c."retiredAt" IS NULL
      AND EXISTS (
        SELECT 1 FROM (${liveSourcesSql()}) l
        WHERE l.source = c.source AND l.row_id = c."sourceRowId"
          AND l.account_hash = c."accountHash" AND l.user_id = ${userId})`;
}
