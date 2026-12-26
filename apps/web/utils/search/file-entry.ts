import type { storageFileToSearchFile } from "@/utils/storage-ledger/search";
import { sourceWithSpace } from "@/utils/storage-ledger/space-label";
import type { SearchItem } from "@/utils/search/search-everything";

const MAX_SNIPPET_LENGTH = 200;

export function toFileEntry(file: ReturnType<typeof storageFileToSearchFile>) {
  const timestampMs = file.modifiedAt?.getTime() ?? Number.NaN;
  const item: SearchItem = {
    kind: "file",
    id: file.id,
    account: sourceWithSpace(file),
    accounts: [sourceWithSpace(file)],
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
      url: file.openUrl,
      folder: file.folder,
      sourceMessageId: file.sourceMessageId,
    },
  };

  return {
    // One file reached through two mailboxes has two rows but one key.
    dedupeKey: `file:${file.source}:${file.fileId}`,
    item,
    timestampMs: Number.isNaN(timestampMs)
      ? Number.NEGATIVE_INFINITY
      : timestampMs,
  };
}

export function truncateSnippet(value: string): string {
  const collapsed = value.replace(/\s+/g, " ").trim();
  if (collapsed.length <= MAX_SNIPPET_LENGTH) return collapsed;
  const cut = collapsed.slice(0, MAX_SNIPPET_LENGTH - 1);
  // Cut at a word boundary; a single word longer than the limit is cut as is.
  const lastSpace =
    collapsed[MAX_SNIPPET_LENGTH - 1] === " "
      ? cut.length
      : cut.lastIndexOf(" ");
  return `${(lastSpace > 0 ? cut.slice(0, lastSpace) : cut).trimEnd()}…`;
}
