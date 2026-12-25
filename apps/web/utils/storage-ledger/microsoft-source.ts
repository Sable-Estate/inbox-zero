import { getJsonWithBackoff } from "@/utils/storage-ledger/http";
import {
  StorageSyncHttpError,
  type LedgerEntry,
  type PassResult,
  type PassPage,
} from "@/utils/storage-ledger/types";

const GRAPH = "https://graph.microsoft.com/v1.0";
const SELECT =
  "id,name,size,file,folder,parentReference,webUrl,createdDateTime,lastModifiedDateTime,createdBy,shared,deleted";

type GraphItem = {
  id: string;
  name?: string;
  size?: number;
  file?: { mimeType?: string; hashes?: { quickXorHash?: string } };
  folder?: unknown;
  deleted?: unknown;
  shared?: unknown;
  webUrl?: string;
  createdDateTime?: string;
  lastModifiedDateTime?: string;
  createdBy?: { user?: { email?: string } };
  parentReference?: { id?: string; path?: string };
};

type GraphPage = {
  value: GraphItem[];
  "@odata.nextLink"?: string;
  "@odata.deltaLink"?: string;
};

/** Graph drive delta: full enumeration first, then only changes via the deltaLink. */
export async function runMicrosoftSource({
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
  const parentPaths = new Map<string, string>();

  const walk = async (startUrl: string) => {
    let url: string | undefined = startUrl;
    let deltaLink: string | null = null;
    while (url) {
      const page: GraphPage = await getJsonWithBackoff<GraphPage>({
        url,
        token,
        fetchFn,
        sleep,
      });
      const upserts: LedgerEntry[] = [];
      const deletedIds: string[] = [];
      for (const item of page.value) {
        if (item.deleted) deletedIds.push(item.id);
        else if (item.file) {
          upserts.push(
            await toEntry(item, (id) =>
              resolveParentPath({ id, token, fetchFn, sleep, parentPaths }),
            ),
          );
        }
      }
      await onPage({ upserts, deletedIds });
      deltaLink = page["@odata.deltaLink"] ?? deltaLink;
      url = page["@odata.nextLink"];
    }
    return deltaLink;
  };

  if (cursor) {
    try {
      return { cursor: await walk(cursor), full: false };
    } catch (error) {
      // 410: the delta token expired, so enumerate everything again.
      if (!(error instanceof StorageSyncHttpError && error.status === 410))
        throw error;
    }
  }
  const deltaLink = await walk(
    `${GRAPH}/me/drive/root/delta?$select=${SELECT}`,
  );
  return { cursor: deltaLink, full: true };
}

async function toEntry(
  item: GraphItem,
  folderPathFor: (parentId: string) => Promise<string | undefined>,
): Promise<LedgerEntry> {
  const parentId = item.parentReference?.id;
  return {
    fileId: item.id,
    name: item.name ?? item.id,
    mimeType: item.file?.mimeType,
    sizeBytes: item.size,
    folderPath: parentId
      ? await folderPathFor(parentId)
      : cleanPath(item.parentReference?.path),
    createdAt: parseDate(item.createdDateTime),
    modifiedAt: parseDate(item.lastModifiedDateTime),
    ownerEmail: item.createdBy?.user?.email,
    shared: !!item.shared,
    webUrl: item.webUrl,
    checksum: item.file?.hashes?.quickXorHash,
  };
}

// Delta items carry no parent path, so ask once per parent folder.
async function resolveParentPath({
  id,
  token,
  fetchFn,
  sleep,
  parentPaths,
}: {
  id: string;
  token: string;
  fetchFn: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  parentPaths: Map<string, string>;
}) {
  const known = parentPaths.get(id);
  if (known !== undefined) return known;
  let path = "/";
  try {
    const folder = await getJsonWithBackoff<GraphItem>({
      url: `${GRAPH}/me/drive/items/${encodeURIComponent(id)}?$select=id,name,parentReference`,
      token,
      fetchFn,
      sleep,
    });
    const parent = cleanPath(folder.parentReference?.path);
    path = parent
      ? `${parent === "/" ? "" : parent}/${folder.name ?? ""}`
      : "/";
  } catch (error) {
    if (!(error instanceof StorageSyncHttpError && error.status === 404))
      throw error;
  }
  parentPaths.set(id, path);
  return path;
}

function cleanPath(path: string | undefined) {
  if (!path) return;
  const cleaned = path
    .replace(/^\/drive\/root:?/, "")
    .replace(/^\/drives\/[^/]+\/root:?/, "");
  return cleaned || "/";
}

function parseDate(value: string | undefined) {
  return value ? new Date(value) : undefined;
}
