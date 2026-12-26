import { createHash } from "node:crypto";
import prisma from "@/utils/prisma";
import { keepLiveItems } from "@/utils/engine/search";
import type {
  EngineSource,
  SearchResponse,
  TimelineDirection,
} from "@/utils/engine/types";
import {
  conversationKey,
  type EngineSearchRow,
  lineForSource,
} from "@/utils/search/engine-sources";
import { searchItemOpenTarget } from "@/utils/search/search-open";
import { loadLedgerFiles } from "@/utils/search/search-everything";
import { prefixPath } from "@/utils/path";
import type { CopyPlaces, ProjectCopyPlace } from "@/utils/people/projects";
import { createScopedLogger } from "@/utils/logger";
import { ProjectsUnreachableError } from "@/utils/projects/access";

const logger = createScopedLogger("people");

export type EngineRow = SearchResponse["items"][number] & {
  direction?: TimelineDirection;
  shared?: boolean;
};

export type ActivityRow = {
  key: string;
  kind: "email" | "chat" | "file" | "event";
  title: string;
  date: string | null;
  direction: TimelineDirection | null;
  // The conversation an email belongs to, exactly as the search gives it.
  conversation: string | null;
  // none: the place of the row is not known, so it opens nowhere.
  open: { type: "internal" | "external"; href: string } | { type: "none" };
  // A colleague's copy in one of your projects.
  inProject: { id: string; name: string } | null;
};

const CHAT_SOURCES: EngineSource[] = ["slack", "teams"];

// Rows of the engine, as the person may see them, each with the place it opens.
// A colleague's copy shows only where it stands in a project the person still
// has, and opens in that project, never in a mailbox. A copy whose original the
// person may see is not a row of its own: the original shows the project's
// name instead, on whichever page the original comes. The original counts only
// when it is really there: on this page, or found by originalsOf, one look-up
// for all copies of the page together. Otherwise the copy stands alone.
export async function activityRows({
  userId,
  emailAccountId,
  personId,
  items,
  copyPlaces,
  originalsOf,
}: {
  userId: string;
  emailAccountId: string;
  personId: string;
  items: EngineRow[];
  copyPlaces: () => Promise<CopyPlaces>;
  originalsOf: (copies: EngineRow[]) => Promise<Set<string>>;
}): Promise<ActivityRow[]> {
  const live = await keepLiveItems(userId, personId, items);
  const { existing } = live;
  const keptItems = live.keptItems.filter((i) => !i.shared);
  const keptKeys = new Set(keptItems.map(keyOf));
  const copiesWithOriginKeys = await copiesWithOrigin(
    live.keptItems.filter((i) => i.shared),
    keptKeys,
    originalsOf,
  );
  const rowIdOf = new Map(existing.map((c) => [c.id, c.sourceRowId]));

  const withRow = (i: EngineRow): EngineSearchRow => ({
    ...i,
    matched: i.matched ?? [],
    source_row_id: rowIdOf.get(i.connection_id) ?? "",
  });
  const mailRowIds = [
    ...new Set(
      keptItems
        .filter((i) => lineForSource(i.source)?.group === "email")
        .map((i) => rowIdOf.get(i.connection_id) ?? ""),
    ),
  ];
  const accounts = new Map(
    (
      await prisma.emailAccount.findMany({
        where: { id: { in: mailRowIds }, userId },
        select: { id: true, email: true },
      })
    ).map((a) => [a.id, a.email]),
  );
  const files = await loadLedgerFiles(
    userId,
    keptItems.filter((i) => i.kind === "file").map(withRow),
  );
  const chats = await chatPlaces(
    userId,
    keptItems.filter((i) => CHAT_SOURCES.includes(i.source)).map(withRow),
  );
  const places = await placesOf(items, copyPlaces);

  return items.flatMap((item): ActivityRow[] => {
    const base = {
      key: opaqueKey(item),
      title: item.title ?? "",
      date:
        item.dates?.sent_at ??
        item.dates?.created_at ??
        item.dates?.start_at ??
        null,
      direction: item.direction ?? null,
    };
    if (item.shared) {
      if (copiesWithOriginKeys.has(keyOf(item))) return [];
      const place = places.get(keyOf(item));
      if (!place) return [];
      return [
        {
          ...base,
          kind: item.kind === "file" ? "file" : "email",
          conversation: null,
          open: {
            type: "internal",
            href: prefixPath(
              emailAccountId,
              `/projects/${place.projectId}?item=${encodeURIComponent(place.shareId)}`,
            ),
          },
          inProject: { id: place.projectId, name: place.projectName },
        },
      ];
    }
    if (!keptKeys.has(keyOf(item))) return [];
    const row = withRow(item);
    const kind = rowKind(item);
    let open: ActivityRow["open"] = { type: "none" };
    const line = lineForSource(item.source);
    if (line && row.source_row_id) {
      const entry = line.toEntries([row], {
        accounts,
        files,
        queryWords: [],
        personWords: [],
      })[0];
      if (entry) {
        const target = searchItemOpenTarget(entry.item, emailAccountId);
        if (target.type !== "none") open = target;
      }
    } else if (CHAT_SOURCES.includes(item.source)) {
      const place = chats.get(keyOf(item));
      if (place)
        open = {
          type: "internal",
          href: prefixPath(
            place.emailAccountId,
            `/mail/chats?conversationId=${encodeURIComponent(place.conversationId)}`,
          ),
        };
    }
    return [
      {
        ...base,
        kind,
        conversation: kind === "email" ? (conversationKey(row) ?? null) : null,
        open,
        inProject: projectOf(places.get(keyOf(item))),
      },
    ];
  });
}

// Keys of the copies whose original is really there. A look-up that fails
// leaves the copies standing alone: a row twice is better than a row gone.
async function copiesWithOrigin(
  copies: EngineRow[],
  keptKeys: Set<string>,
  originalsOf: (copies: EngineRow[]) => Promise<Set<string>>,
) {
  const withOrigin = new Set(copies.map(keyOf).filter((k) => keptKeys.has(k)));
  const missing = copies.filter((c) => !withOrigin.has(keyOf(c)));
  if (!missing.length) return withOrigin;
  try {
    for (const key of await originalsOf(missing)) withOrigin.add(key);
  } catch (error) {
    logger.warn("Look-up of originals failed", { error });
  }
  return withOrigin;
}

// A page with no copy loses only the project's name when the lookup fails. A
// page with a copy never leaves rows out: an incomplete answer is "try again".
async function placesOf(
  items: EngineRow[],
  copyPlaces: () => Promise<CopyPlaces>,
) {
  if (!items.length) return new Map<string, ProjectCopyPlace>();
  const hasCopy = items.some((i) => i.shared);
  try {
    const { places, complete } = await copyPlaces();
    if (hasCopy && !complete) throw new ProjectsUnreachableError();
    return places;
  } catch (error) {
    if (hasCopy) throw error;
    return new Map<string, ProjectCopyPlace>();
  }
}

function projectOf(place: ProjectCopyPlace | undefined) {
  return place ? { id: place.projectId, name: place.projectName } : null;
}

// What the browser gets: a chat's item id holds the provider's own chat id.
function opaqueKey(item: { connection_id: string; item_id: string }) {
  return createHash("sha256").update(keyOf(item)).digest("hex").slice(0, 24);
}

function keyOf(item: { connection_id: string; item_id: string }) {
  return `${item.connection_id}|${item.item_id}`;
}

function rowKind(item: EngineRow): ActivityRow["kind"] {
  if (item.kind === "email") return "email";
  if (item.kind === "file") return "file";
  if (item.kind === "message") return "chat";
  return "event";
}

// The place of a chat in Messages: only when the conversation is stored here
// for the signed-in person.
async function chatPlaces(userId: string, rows: EngineSearchRow[]) {
  const places = new Map<
    string,
    { conversationId: string; emailAccountId: string }
  >();
  const provider = (row: EngineSearchRow) =>
    row.container?.channel ?? row.item_id.replace(/^conversation\//, "");
  if (!rows.length) return places;
  const found = await prisma.chatReadConversation.findMany({
    where: {
      connection: { emailAccount: { userId } },
      OR: rows.map((r) => ({
        connectionId: r.source_row_id,
        providerConversationId: provider(r),
      })),
    },
    select: {
      id: true,
      connectionId: true,
      providerConversationId: true,
      connection: { select: { emailAccountId: true } },
    },
  });
  for (const row of rows) {
    const hit = found.find(
      (c) =>
        c.connectionId === row.source_row_id &&
        c.providerConversationId === provider(row),
    );
    if (hit)
      places.set(keyOf(row), {
        conversationId: hit.id,
        emailAccountId: hit.connection.emailAccountId,
      });
  }
  return places;
}
