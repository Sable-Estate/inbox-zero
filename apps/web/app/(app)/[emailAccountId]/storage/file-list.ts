import type { TagUse } from "@/utils/engine/types";
import type { GetStorageFilesResponse } from "@/app/api/user/storage/files/route";

// The tags come only when the engine is on and answered in time.
export type StorageFileItem = Omit<
  GetStorageFilesResponse["files"][number],
  "tags" | "tagsAvailable" | "tagsStale" | "tagsWaiting"
> & {
  tags?: TagUse[];
  tagsAvailable?: boolean;
  tagsStale?: boolean;
  tagsWaiting?: Record<string, "on" | "suggested" | "off">;
};

/** Drive display names for the picker; brand names are not translated. */
export const STORAGE_SOURCE_LABELS: Record<string, string> = {
  raven_drive: "Raven Drive",
  google: "Google Drive",
  microsoft: "OneDrive",
  dropbox: "Dropbox",
  box: "Box",
};

/**
 * A file is identified by its drive source and provider file id, not by the
 * ledger row id: the same file reached through two mailboxes has two rows.
 */
export function storageFileKey(file: {
  source: string;
  fileId: string;
}): string {
  return `${file.source}:${file.fileId}`;
}

/**
 * Appends a page to the list, keeping each file once. Pages are consumed in
 * sort order, so the first occurrence of a key is the winning row; a later
 * duplicate (another mailbox, or the same file changed meanwhile) is skipped.
 * Distinct files are never dropped, and shown rows are never replaced.
 */
export function appendUniqueFiles(
  existing: StorageFileItem[],
  page: StorageFileItem[],
): StorageFileItem[] {
  const seen = new Set(existing.map(storageFileKey));
  const added: StorageFileItem[] = [];
  for (const file of page) {
    const key = storageFileKey(file);
    if (seen.has(key)) continue;
    seen.add(key);
    added.push(file);
  }
  return added.length ? [...existing, ...added] : existing;
}

export function formatFileSize(bytes: number | null): string {
  if (bytes === null) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** A time for today, otherwise the day (and year when it differs). */
export function formatWhen(value: Date | string | null): string {
  if (!value) return "";
  const date = new Date(value);
  const now = new Date();
  if (date.toDateString() === now.toDateString()) {
    return date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  }
  const sameYear = date.getFullYear() === now.getFullYear();
  return date.toLocaleDateString([], {
    day: "numeric",
    month: "short",
    ...(sameYear ? {} : { year: "numeric" }),
  });
}
