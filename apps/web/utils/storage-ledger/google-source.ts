import { getJsonWithBackoff } from "@/utils/storage-ledger/http";
import {
  StorageSyncHttpError,
  type LedgerEntry,
  type PassPage,
  type PassResult,
} from "@/utils/storage-ledger/types";

const API = "https://www.googleapis.com/drive/v3";
const FOLDER_MIME = "application/vnd.google-apps.folder";
const FILE_FIELDS =
  "id,name,mimeType,size,parents,webViewLink,createdTime,modifiedTime,owners(emailAddress),shared,md5Checksum,trashed";

type GoogleFile = {
  id: string;
  name?: string;
  mimeType?: string;
  size?: string;
  parents?: string[];
  webViewLink?: string;
  createdTime?: string;
  modifiedTime?: string;
  owners?: { emailAddress?: string }[];
  shared?: boolean;
  md5Checksum?: string;
  trashed?: boolean;
};

type FileList = { files?: GoogleFile[]; nextPageToken?: string };
type ChangeList = {
  changes?: { fileId: string; removed?: boolean; file?: GoogleFile }[];
  nextPageToken?: string;
  newStartPageToken?: string;
};

/**
 * Google Drive: a full files.list first, then changes.list from the page token
 * taken before that listing. drive.file connections only ever see files Elite
 * made or opened, which is all the API returns to them.
 */
export async function runGoogleSource({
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
  const folderPaths = new Map<string, string>();
  const toEntry = async (file: GoogleFile): Promise<LedgerEntry> => ({
    fileId: file.id,
    name: file.name ?? file.id,
    mimeType: file.mimeType,
    sizeBytes: file.size ? Number(file.size) : undefined,
    folderPath: await folderPathOf(file.parents?.[0], get, folderPaths),
    createdAt: file.createdTime ? new Date(file.createdTime) : undefined,
    modifiedAt: file.modifiedTime ? new Date(file.modifiedTime) : undefined,
    ownerEmail: file.owners?.[0]?.emailAddress,
    shared: !!file.shared,
    webUrl: file.webViewLink,
    checksum: file.md5Checksum,
  });
  const isLiveFile = (file: GoogleFile) =>
    !file.trashed && file.mimeType !== FOLDER_MIME;

  if (cursor) {
    try {
      return await runChanges(cursor);
    } catch (error) {
      // An expired or unknown page token is rejected with 400 or 404.
      const invalid =
        error instanceof StorageSyncHttpError &&
        (error.status === 400 || error.status === 404 || error.status === 410);
      if (!invalid) throw error;
    }
  }
  return runFull();

  async function runFull(): Promise<PassResult> {
    const start = await get<{ startPageToken: string }>(
      `${API}/changes/startPageToken?supportsAllDrives=true`,
    );
    let pageToken: string | undefined;
    do {
      const query = new URLSearchParams({
        q: `trashed = false and mimeType != '${FOLDER_MIME}'`,
        fields: `nextPageToken,files(${FILE_FIELDS})`,
        pageSize: "200",
        supportsAllDrives: "true",
        includeItemsFromAllDrives: "true",
        ...(pageToken ? { pageToken } : {}),
      });
      const list = await get<FileList>(`${API}/files?${query}`);
      const upserts = await Promise.all(
        (list.files ?? []).filter(isLiveFile).map(toEntry),
      );
      await onPage({ upserts, deletedIds: [] });
      pageToken = list.nextPageToken;
    } while (pageToken);
    return { cursor: start.startPageToken, full: true };
  }

  async function runChanges(startToken: string): Promise<PassResult> {
    let pageToken: string | undefined = startToken;
    let next: string | null = startToken;
    while (pageToken) {
      const query = new URLSearchParams({
        pageToken,
        fields: `nextPageToken,newStartPageToken,changes(fileId,removed,file(${FILE_FIELDS}))`,
        pageSize: "200",
        supportsAllDrives: "true",
        includeItemsFromAllDrives: "true",
      });
      const list: ChangeList = await get<ChangeList>(`${API}/changes?${query}`);
      const upserts: LedgerEntry[] = [];
      const deletedIds: string[] = [];
      for (const change of list.changes ?? []) {
        if (change.removed || change.file?.trashed)
          deletedIds.push(change.fileId);
        else if (change.file && isLiveFile(change.file))
          upserts.push(await toEntry(change.file));
      }
      await onPage({ upserts, deletedIds });
      next = list.newStartPageToken ?? next;
      pageToken = list.nextPageToken;
    }
    return { cursor: next, full: false };
  }
}

async function folderPathOf(
  parentId: string | undefined,
  get: <T>(url: string) => Promise<T>,
  cache: Map<string, string>,
): Promise<string> {
  if (!parentId) return "/";
  const known = cache.get(parentId);
  if (known !== undefined) return known;
  let path = "/";
  try {
    const folder = await get<GoogleFile>(
      `${API}/files/${encodeURIComponent(parentId)}?fields=id,name,parents&supportsAllDrives=true`,
    );
    const parent = await folderPathOf(folder.parents?.[0], get, cache);
    path = `${parent === "/" ? "" : parent}/${folder.name ?? ""}`;
  } catch (error) {
    if (!(error instanceof StorageSyncHttpError && error.status === 404))
      throw error;
  }
  cache.set(parentId, path);
  return path;
}
