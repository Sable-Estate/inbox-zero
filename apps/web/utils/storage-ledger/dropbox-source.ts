import { getJsonWithBackoff } from "@/utils/storage-ledger/http";
import { mimeTypeFromName } from "@/utils/storage-ledger/mime";
import {
  StorageSyncHttpError,
  type LedgerEntry,
  type PassPage,
  type PassResult,
} from "@/utils/storage-ledger/types";

// Metadata endpoints only; nothing on content.dropboxapi.com is ever called.
const API = "https://api.dropboxapi.com/2/files";

type DropboxEntry = {
  ".tag": "file" | "folder" | "deleted";
  id?: string;
  name: string;
  path_display?: string;
  client_modified?: string;
  server_modified?: string;
  size?: number;
  content_hash?: string;
  sharing_info?: unknown;
};

type ListResult = {
  entries: DropboxEntry[];
  cursor: string;
  has_more: boolean;
};

/**
 * Dropbox: list_folder over the whole tree, followed to the last page, then
 * list_folder/continue from the saved cursor. Dropbox reports a removal by path
 * with no file id, so any removal sends the pass back to a full listing, which
 * is what lets the ledger mark the missing rows deleted.
 */
export async function runDropboxSource({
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
  const post = <T>(path: string, body: unknown) =>
    getJsonWithBackoff<T>({
      url: `${API}/${path}`,
      token,
      fetchFn,
      sleep,
      body,
    });

  if (cursor) {
    try {
      const result = await runChanges(cursor);
      if (result) return result;
    } catch (error) {
      if (!isInvalidCursor(error)) throw error;
    }
  }
  return runFull();

  async function runFull(): Promise<PassResult> {
    let list = await post<ListResult>("list_folder", {
      path: "",
      recursive: true,
      limit: 1000,
      include_deleted: false,
    });
    while (true) {
      await onPage({
        upserts: list.entries.filter(isFile).map(toEntry),
        deletedIds: [],
      });
      if (!list.has_more) return { cursor: list.cursor, full: true };
      list = await post<ListResult>("list_folder/continue", {
        cursor: list.cursor,
      });
    }
  }

  // Null when a removal was seen and the caller must list everything again.
  async function runChanges(startCursor: string): Promise<PassResult | null> {
    let next = startCursor;
    let sawRemoval = false;
    while (true) {
      const list = await post<ListResult>("list_folder/continue", {
        cursor: next,
      });
      sawRemoval ||= list.entries.some((entry) => entry[".tag"] === "deleted");
      await onPage({
        upserts: list.entries.filter(isFile).map(toEntry),
        deletedIds: [],
      });
      next = list.cursor;
      if (!list.has_more) break;
    }
    return sawRemoval ? null : { cursor: next, full: false };
  }
}

function isFile(entry: DropboxEntry): entry is DropboxEntry & { id: string } {
  return entry[".tag"] === "file" && !!entry.id;
}

function isInvalidCursor(error: unknown) {
  if (!(error instanceof StorageSyncHttpError)) return false;
  // list_folder/continue answers 409 with a "reset" error when the cursor is no longer usable.
  return (
    (error.status === 409 &&
      (error.detail.includes('"reset"') || error.detail.includes("reset/"))) ||
    (error.status === 400 && error.detail.toLowerCase().includes("cursor"))
  );
}

function toEntry(entry: DropboxEntry & { id: string }): LedgerEntry {
  const path = entry.path_display ?? `/${entry.name}`;
  const folderPath = path.slice(0, path.lastIndexOf("/")) || "/";
  return {
    fileId: entry.id,
    name: entry.name,
    mimeType: mimeTypeFromName(entry.name),
    sizeBytes: entry.size,
    folderPath,
    createdAt: entry.client_modified
      ? new Date(entry.client_modified)
      : undefined,
    modifiedAt: entry.server_modified
      ? new Date(entry.server_modified)
      : undefined,
    shared: !!entry.sharing_info,
    webUrl: `https://www.dropbox.com/home${encodeURI(folderPath === "/" ? "" : folderPath)}?preview=${encodeURIComponent(entry.name)}`,
    checksum: entry.content_hash,
  };
}
