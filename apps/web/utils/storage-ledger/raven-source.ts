import type {
  LedgerEntry,
  PassPage,
  PassResult,
} from "@/utils/storage-ledger/types";

const PAGE_SIZE = 100;

export type RavenItem = {
  file_id: string;
  name: string;
  type?: string;
  size?: number;
  created_at?: string;
  updated_at?: string;
  content_hash?: string;
  content_type?: string;
};

export type RavenListPage = { items: RavenItem[]; nextMarker?: string };

/**
 * Raven Drive has no change feed in this client, so every pass is a full walk
 * from the top folder, paging each folder with its marker.
 */
export async function runRavenSource({
  listFolder,
  onPage,
}: {
  listFolder: (args: {
    folderId: string;
    marker?: string;
    limit: number;
  }) => Promise<RavenListPage>;
  onPage: (page: PassPage) => Promise<void>;
}): Promise<PassResult> {
  const queue: { folderId: string; path: string }[] = [
    { folderId: "root", path: "/" },
  ];
  const visited = new Set<string>();
  for (let folder = queue.shift(); folder; folder = queue.shift()) {
    if (visited.has(folder.folderId)) continue;
    visited.add(folder.folderId);
    let marker: string | undefined;
    do {
      const page = await listFolder({
        folderId: folder.folderId,
        marker,
        limit: PAGE_SIZE,
      });
      const upserts: LedgerEntry[] = [];
      for (const item of page.items) {
        if (item.type === "folder") {
          queue.push({
            folderId: item.file_id,
            path: `${folder.path === "/" ? "" : folder.path}/${item.name}`,
          });
        } else upserts.push(toEntry(item, folder.path));
      }
      await onPage({ upserts, deletedIds: [] });
      marker = page.nextMarker || undefined;
    } while (marker);
  }
  return { cursor: null, full: true };
}

function toEntry(item: RavenItem, folderPath: string): LedgerEntry {
  return {
    fileId: item.file_id,
    name: item.name,
    mimeType: item.content_type,
    sizeBytes: item.size,
    folderPath,
    createdAt: item.created_at ? new Date(item.created_at) : undefined,
    modifiedAt: item.updated_at ? new Date(item.updated_at) : undefined,
    shared: false,
    checksum: item.content_hash,
  };
}
