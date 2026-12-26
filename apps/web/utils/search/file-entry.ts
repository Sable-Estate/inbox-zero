import type { storageFileToSearchFile } from "@/utils/storage-ledger/search";
import type { SearchItem } from "@/utils/search/search-everything";

const MAX_SNIPPET_LENGTH = 200;

export function toFileEntry(file: ReturnType<typeof storageFileToSearchFile>) {
  const timestampMs = file.modifiedAt?.getTime() ?? Number.NaN;
  const item: SearchItem = {
    kind: "file",
    id: file.id,
    account: file.sourceLabel,
    accounts: [file.sourceLabel],
    title: file.name,
    people: [],
    date:
      file.modifiedAt && !Number.isNaN(timestampMs)
        ? file.modifiedAt.toISOString()
        : null,
    snippet: truncateSnippet(file.folder ?? ""),
    threadId: null,
    open: {
      kind: "file",
      emailAccountId: file.emailAccountId,
      fileId: file.id,
      source: file.source,
      url: file.link,
      folder: file.folder,
      sourceMessageId: file.sourceMessageId,
    },
  };

  return {
    dedupeKey: `file:${file.id}`,
    item,
    timestampMs: Number.isNaN(timestampMs)
      ? Number.NEGATIVE_INFINITY
      : timestampMs,
  };
}

export function truncateSnippet(value: string): string {
  const collapsed = value.replace(/\s+/g, " ").trim();
  if (collapsed.length <= MAX_SNIPPET_LENGTH) return collapsed;
  return `${collapsed.slice(0, MAX_SNIPPET_LENGTH - 1)}…`;
}
