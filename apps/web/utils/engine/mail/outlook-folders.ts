import { redis } from "@/utils/redis";
import { createScopedLogger } from "@/utils/logger";
import {
  getOutlookMailFoldersPage,
  resolveOutlookLocalMailFolderIds,
} from "@/utils/outlook/local-mail-sync";
import type { OutlookClient } from "@/utils/outlook/client-types";
import type { RunClock } from "@/utils/engine/run-clock";
import { MessageError, type Priority } from "@/utils/engine/mail/pass-types";

const logger = createScopedLogger("engine-mail");

const TREE_KEPT_MS = 60 * 60 * 1000;
const FOLDERS_PAGE = 100;
const MAX_DEPTH = 100;

type Entry = [id: string, parentId: string, name: string];

export type FolderInfo = {
  keptOut: boolean;
  folder: "inbox" | "sent" | "archive";
  // The name of one of the person's own folders; never a system folder's.
  label?: string;
};

export function folderTree({
  client,
  emailAccountId,
  clock,
}: {
  client: OutlookClient;
  emailAccountId: string;
  clock: RunClock;
}) {
  const key = `engine-mail-folders:${emailAccountId}`;
  let loaded: {
    at: number;
    byId: Map<string, { parentId: string; name: string }>;
  } | null = null;
  let system: Record<string, string> | null = null;
  const unknownAfterReread = new Set<string>();

  async function load(priority: Priority, fresh: boolean) {
    system ??= await resolveOutlookLocalMailFolderIds({
      client,
      emailAccountId,
    });
    const now = clock.now().getTime();
    if (!fresh && loaded && now - loaded.at < TREE_KEPT_MS) return;
    if (!fresh) {
      const cached = await redis
        .get<{ at: number; entries: Entry[] }>(key)
        .catch(() => null);
      if (cached && now - cached.at < TREE_KEPT_MS) {
        loaded = { at: cached.at, byId: toMap(cached.entries) };
        return;
      }
    }
    const entries = await readEntries(priority);
    loaded = { at: now, byId: toMap(entries) };
    await redis.set(key, { at: now, entries }, { ex: 3600 }).catch(() => null);
  }

  async function readEntries(priority: Priority) {
    const entries: Entry[] = [];
    const read = async (parentFolderId?: string) => {
      let cursor: string | undefined;
      do {
        const page = await getOutlookMailFoldersPage({
          client,
          logger,
          emailAccountId,
          limit: FOLDERS_PAGE,
          priority,
          parentFolderId,
          cursor,
        });
        for (const f of page.folders) {
          entries.push([f.id, f.parentFolderId ?? "", f.displayName ?? ""]);
          if ((f.childFolderCount ?? 0) > 0) await read(f.id);
        }
        cursor = page.nextCursor;
      } while (cursor);
    };
    await read();
    return entries;
  }

  return {
    // Rereads the tree once for a folder it does not know; still unknown: it
    // is unreadable.
    async classify(
      folderId: string | null | undefined,
      priority: Priority,
    ): Promise<FolderInfo> {
      if (!folderId) throw new MessageError("Message without a folder");
      await load(priority, false);
      if (!loaded?.byId.has(folderId)) {
        if (unknownAfterReread.has(folderId))
          throw new MessageError("Unknown mail folder");
        await load(priority, true);
        if (!loaded?.byId.has(folderId)) {
          unknownAfterReread.add(folderId);
          throw new MessageError("Unknown mail folder");
        }
      }
      return describe(folderId);
    },
  };

  function describe(folderId: string): FolderInfo {
    const sys = system as Record<string, string>;
    const out = [sys.drafts, sys.deleteditems, sys.junkemail];
    const byId = loaded!.byId;
    let keptOut = false;
    for (
      let id: string | undefined = folderId, depth = 0;
      id && depth < MAX_DEPTH;
      id = byId.get(id)?.parentId, depth++
    ) {
      if (out.includes(id)) keptOut = true;
    }
    // Mail in a folder below Inbox or Sent Items is still of that side.
    let folder: FolderInfo["folder"] = "archive";
    for (
      let id: string | undefined = folderId, depth = 0;
      id && depth < MAX_DEPTH;
      id = byId.get(id)?.parentId, depth++
    ) {
      if (id === sys.inbox) {
        folder = "inbox";
        break;
      }
      if (id === sys.sentitems) {
        folder = "sent";
        break;
      }
    }
    const systemIds = Object.values(sys);
    const name = byId.get(folderId)?.name;
    return {
      keptOut,
      folder,
      label: !systemIds.includes(folderId) && name ? name : undefined,
    };
  }
}

function toMap(entries: Entry[]) {
  return new Map(
    entries.map(([id, parentId, name]) => [id, { parentId, name }]),
  );
}
