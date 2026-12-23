import { getJsonWithBackoff } from "@/utils/storage-ledger/http";
import { mimeTypeFromName } from "@/utils/storage-ledger/mime";
import {
  StorageSyncHttpError,
  type LedgerEntry,
  type PassPage,
  type PassResult,
} from "@/utils/storage-ledger/types";

const API = "https://api.box.com/2.0";
const FIELDS =
  "id,type,name,size,created_at,modified_at,owned_by,shared_link,sha1,path_collection,item_status";
const PAGE_LIMIT = 1000;

// Reads and listings are ignored, or the ledger would churn on every preview.
const FILE_EVENTS = new Set([
  "ITEM_CREATE",
  "ITEM_UPLOAD",
  "ITEM_UPDATE",
  "ITEM_COPY",
  "ITEM_MOVE",
  "ITEM_RENAME",
  "ITEM_TRASH",
  "ITEM_UNTRASH",
  "ITEM_UNDELETE_VIA_TRASH",
  "DELETE",
]);

type BoxItem = {
  id: string;
  type: "file" | "folder" | "web_link";
  name?: string;
  size?: number;
  created_at?: string;
  modified_at?: string;
  owned_by?: { login?: string };
  shared_link?: unknown;
  sha1?: string;
  path_collection?: { entries?: { id: string; name: string }[] };
  item_status?: string;
};

type BoxEvent = {
  event_id: string;
  event_type: string;
  source?: { id?: string; type?: string };
};

type EventPage = {
  entries?: BoxEvent[];
  chunk_size: number;
  next_stream_position: string | number;
};

/**
 * Box: a folder-by-folder walk for the full pass, then the user event stream
 * from the position taken before that walk. The stream can repeat or reorder
 * events, so each touched file is re-read and the ledger follows its current
 * state instead of replaying the events.
 */
export async function runBoxSource({
  token,
  cursor,
  fetchFn = fetch,
  sleep,
  onPage,
}: {
  token: string;
  cursor: string | null;
  fetchFn?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  onPage: (page: PassPage) => Promise<void>;
}): Promise<PassResult> {
  const get = <T>(url: string) =>
    getJsonWithBackoff<T>({ url, token, fetchFn, sleep });
  const events = (position: string) =>
    get<EventPage>(
      `${API}/events?${new URLSearchParams({ stream_type: "changes", stream_position: position, limit: "500" })}`,
    );

  if (cursor) {
    try {
      const result = await runChanges(cursor);
      if (result) return result;
    } catch (error) {
      if (!isInvalidPosition(error)) throw error;
    }
  }
  return runFull();

  async function runFull(): Promise<PassResult> {
    const start = await events("now");
    const queue = ["0"];
    for (let folderId = queue.shift(); folderId; folderId = queue.shift()) {
      let marker: string | undefined;
      try {
        do {
          const query = new URLSearchParams({
            usemarker: "true",
            limit: String(PAGE_LIMIT),
            fields: FIELDS,
            ...(marker ? { marker } : {}),
          });
          const list = await get<{
            entries?: BoxItem[];
            next_marker?: string;
          }>(`${API}/folders/${encodeURIComponent(folderId)}/items?${query}`);
          const entries = list.entries ?? [];
          for (const item of entries)
            if (item.type === "folder" && item.item_status !== "trashed")
              queue.push(item.id);
          await onPage({
            upserts: entries.filter(isLiveFile).map(toEntry),
            deletedIds: [],
          });
          marker = list.next_marker || undefined;
        } while (marker);
      } catch (error) {
        // A folder this user cannot open must not throw away the whole pass.
        if (!isSkippableFolder(error)) throw error;
      }
    }
    return { cursor: String(start.next_stream_position), full: true };
  }

  // Null when a folder moved or went away, which makes every path below it stale.
  async function runChanges(startPosition: string): Promise<PassResult | null> {
    let position = startPosition;
    const seenEvents = new Set<string>();
    const fileIds = new Set<string>();
    let folderChanged = false;
    while (true) {
      const page = await events(position);
      for (const event of page.entries ?? []) {
        if (seenEvents.has(event.event_id)) continue;
        seenEvents.add(event.event_id);
        if (!FILE_EVENTS.has(event.event_type) || !event.source?.id) continue;
        if (event.source.type === "folder") folderChanged = true;
        else if (event.source.type === "file") fileIds.add(event.source.id);
      }
      position = String(page.next_stream_position);
      if (!page.chunk_size) break;
    }

    const upserts: LedgerEntry[] = [];
    const deletedIds: string[] = [];
    for (const id of fileIds) {
      try {
        const item = await get<BoxItem>(
          `${API}/files/${encodeURIComponent(id)}?${new URLSearchParams({ fields: FIELDS })}`,
        );
        if (isLiveFile(item)) upserts.push(toEntry(item));
        else deletedIds.push(id);
      } catch (error) {
        if (
          !(
            error instanceof StorageSyncHttpError &&
            [403, 404, 410].includes(error.status)
          )
        )
          throw error;
        deletedIds.push(id);
      }
    }
    await onPage({ upserts, deletedIds });
    return folderChanged ? null : { cursor: position, full: false };
  }
}

function isLiveFile(item: BoxItem) {
  return item.type === "file" && (item.item_status ?? "active") === "active";
}

function isSkippableFolder(error: unknown) {
  return (
    error instanceof StorageSyncHttpError &&
    (error.status === 403 || error.status === 404)
  );
}

function isInvalidPosition(error: unknown) {
  return (
    error instanceof StorageSyncHttpError &&
    (error.status === 400 || error.status === 404 || error.status === 410)
  );
}

function toEntry(item: BoxItem): LedgerEntry {
  const folders = (item.path_collection?.entries ?? [])
    .filter((entry) => entry.id !== "0")
    .map((entry) => entry.name);
  return {
    fileId: item.id,
    name: item.name ?? item.id,
    mimeType: mimeTypeFromName(item.name ?? ""),
    sizeBytes: item.size,
    folderPath: `/${folders.join("/")}`,
    createdAt: item.created_at ? new Date(item.created_at) : undefined,
    modifiedAt: item.modified_at ? new Date(item.modified_at) : undefined,
    ownerEmail: item.owned_by?.login,
    shared: !!item.shared_link,
    webUrl: `https://app.box.com/file/${item.id}`,
    checksum: item.sha1,
  };
}
