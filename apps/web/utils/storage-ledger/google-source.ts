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
  "id,name,mimeType,size,parents,webViewLink,createdTime,modifiedTime,owners(emailAddress),shared,md5Checksum,trashed,driveId";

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
  driveId?: string;
};

type FileList = {
  files?: GoogleFile[];
  nextPageToken?: string;
  incompleteSearch?: boolean;
};
type ChangeList = {
  changes?: {
    changeType?: string;
    driveId?: string;
    fileId: string;
    removed?: boolean;
    file?: GoogleFile;
  }[];
  nextPageToken?: string;
  newStartPageToken?: string;
};

/** The Shared Drive was deleted or this person lost access to it. */
export class GoogleDriveLostError extends Error {}

/**
 * Only an answer that says "not found" or names a missing permission means
 * access is gone. A 403 with any other or no reason (a rate limit, a project
 * refusal, an HTML error page) is treated as temporary and removes nothing.
 */
const NO_ACCESS_REASONS = new Set([
  "forbidden",
  "insufficientFilePermissions",
  "insufficientPermissions",
  "teamDriveMembershipRequired",
  "notFound",
]);

function isNoAccess(error: StorageSyncHttpError) {
  return error.status === 403 && NO_ACCESS_REASONS.has(error.reason);
}

function isDriveLost(error: unknown) {
  return (
    error instanceof StorageSyncHttpError &&
    (error.status === 404 || isNoAccess(error))
  );
}

/**
 * Google Drive: a full files.list first, then changes.list from the page token
 * taken before that listing. drive.file connections only ever see files Elite
 * made or opened, which is all the API returns to them.
 *
 * With `driveId` it reads that one Shared Drive through its own listing and
 * change list. Without it, files of the drives in `skipDriveIds` are left to
 * those passes; `findDrives` adds a listing with corpora=allDrives, used only
 * to report the drives a limited link can see through `onDriveSeen`.
 */
export async function runGoogleSource({
  token,
  cursor,
  driveId,
  skipDriveIds,
  findDrives = false,
  onDriveSeen,
  fetchFn = fetch,
  sleep,
  onPage,
}: {
  token: string;
  cursor: string | null;
  driveId?: string;
  skipDriveIds?: ReadonlySet<string>;
  findDrives?: boolean;
  onDriveSeen?: (driveId: string) => void;
  fetchFn?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  onPage: (page: PassPage) => Promise<void>;
}): Promise<PassResult> {
  const get = <T>(url: string) =>
    getJsonWithBackoff<T>({ url, token, fetchFn, sleep });
  const folderPaths = new Map<string, string>();
  const toEntry = async (file: GoogleFile): Promise<LedgerEntry> => ({
    fileId: file.id,
    driveId: file.driveId,
    name: file.name ?? file.id,
    mimeType: file.mimeType,
    sizeBytes: file.size ? Number(file.size) : undefined,
    folderPath: await folderPathOf(
      file.parents?.[0],
      get,
      folderPaths,
      driveId ?? file.driveId,
    ),
    createdAt: file.createdTime ? new Date(file.createdTime) : undefined,
    modifiedAt: file.modifiedTime ? new Date(file.modifiedTime) : undefined,
    ownerEmail: file.owners?.[0]?.emailAddress,
    shared: !!file.shared,
    webUrl: file.webViewLink,
    checksum: file.md5Checksum,
  });
  const isLiveFile = (file: GoogleFile) =>
    !file.trashed && file.mimeType !== FOLDER_MIME;
  const isOwnFile = (file: GoogleFile) => {
    if (!file.driveId) return true;
    onDriveSeen?.(file.driveId);
    return !skipDriveIds?.has(file.driveId);
  };
  // Inside a Shared Drive pass a 404 or a refusal that is not a rate limit
  // means the drive is gone for this person.
  // A 404 on a change token only says the token is stale; the fresh listing
  // then decides whether the drive itself is gone.
  const guard = async <T>(call: () => Promise<T>, tokenCall = false) => {
    try {
      return await call();
    } catch (error) {
      const gone =
        tokenCall && error instanceof StorageSyncHttpError
          ? isNoAccess(error)
          : isDriveLost(error);
      if (driveId && gone) throw new GoogleDriveLostError();
      throw error;
    }
  };

  if (cursor) {
    try {
      return await runChanges(cursor);
    } catch (error) {
      // An expired or unknown page token is rejected with 400 or 404; the
      // fresh listing then finds out whether the drive itself is gone.
      const invalid =
        error instanceof StorageSyncHttpError &&
        (error.status === 400 || error.status === 404 || error.status === 410);
      if (!invalid) throw error;
    }
  }
  return runFull();

  async function runFull(): Promise<PassResult> {
    const startQuery = new URLSearchParams({
      supportsAllDrives: "true",
      ...(driveId ? { driveId } : {}),
    });
    const start = await guard(() =>
      get<{ startPageToken: string }>(
        `${API}/changes/startPageToken?${startQuery}`,
      ),
    );
    let incomplete = false;
    let pageToken: string | undefined;
    do {
      const query = new URLSearchParams({
        q: `trashed = false and mimeType != '${FOLDER_MIME}'`,
        fields: `nextPageToken,incompleteSearch,files(${FILE_FIELDS})`,
        pageSize: "200",
        supportsAllDrives: "true",
        includeItemsFromAllDrives: "true",
        ...(driveId ? { corpora: "drive", driveId } : {}),
        ...(pageToken ? { pageToken } : {}),
      });
      const list = await guard(() => get<FileList>(`${API}/files?${query}`));
      // Google says some results may be missing: this listing is never "full".
      if (list.incompleteSearch) incomplete = true;
      const upserts = await Promise.all(
        (list.files ?? [])
          .filter((file) => isLiveFile(file) && isOwnFile(file))
          .map(toEntry),
      );
      await onPage({ upserts, deletedIds: [] });
      pageToken = list.nextPageToken;
    } while (pageToken);
    if (incomplete) return { cursor: null, full: false };
    // The person's own files are listed first; a failing or unfinished search
    // for drives never stops them.
    const discovered =
      findDrives && !driveId ? await discoverDrives().catch(() => false) : true;
    // Drives that could not all be found are looked for again with the next
    // pass, but the person's own listing was complete.
    return { cursor: discovered ? start.startPageToken : null, full: true };
  }

  // corpora=allDrives may be incomplete, so it only finds drives; the person's
  // own rows, unseen sweep and cursor come from the default listing.
  async function discoverDrives() {
    let complete = true;
    let pageToken: string | undefined;
    do {
      const query = new URLSearchParams({
        q: `trashed = false and mimeType != '${FOLDER_MIME}'`,
        fields: "nextPageToken,incompleteSearch,files(driveId)",
        pageSize: "200",
        supportsAllDrives: "true",
        includeItemsFromAllDrives: "true",
        corpora: "allDrives",
        ...(pageToken ? { pageToken } : {}),
      });
      const list = await get<FileList>(`${API}/files?${query}`);
      if (list.incompleteSearch) complete = false;
      for (const file of list.files ?? [])
        if (file.driveId) onDriveSeen?.(file.driveId);
      pageToken = list.nextPageToken;
    } while (pageToken);
    return complete;
  }

  async function runChanges(startToken: string): Promise<PassResult> {
    let pageToken: string | undefined = startToken;
    let next: string | null = startToken;
    while (pageToken) {
      const query = new URLSearchParams({
        pageToken,
        fields: `nextPageToken,newStartPageToken,changes(changeType,driveId,fileId,removed,file(${FILE_FIELDS}))`,
        pageSize: "200",
        supportsAllDrives: "true",
        includeItemsFromAllDrives: "true",
        ...(driveId ? { driveId } : {}),
      });
      const list: ChangeList = await guard(
        () => get<ChangeList>(`${API}/changes?${query}`),
        true,
      );
      const upserts: LedgerEntry[] = [];
      const deletedIds: string[] = [];
      for (const change of list.changes ?? []) {
        if (change.changeType === "drive") {
          if (change.driveId) onDriveSeen?.(change.driveId);
          continue;
        }
        if (change.removed || change.file?.trashed)
          deletedIds.push(change.fileId);
        else if (change.file && isLiveFile(change.file)) {
          // A file that moved into a drive read on its own is that pass's now.
          if (isOwnFile(change.file)) upserts.push(await toEntry(change.file));
        }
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
  driveId?: string,
): Promise<string> {
  // A Shared Drive's root has the drive's id; Google names it "Drive".
  if (!parentId || parentId === driveId) return "/";
  const known = cache.get(parentId);
  if (known !== undefined) return known;
  let path = "/";
  try {
    const folder = await get<GoogleFile>(
      `${API}/files/${encodeURIComponent(parentId)}?fields=id,name,parents,driveId&supportsAllDrives=true`,
    );
    if (folder.driveId && folder.id === folder.driveId) {
      cache.set(parentId, "/");
      return "/";
    }
    const parent = await folderPathOf(folder.parents?.[0], get, cache, driveId);
    path = `${parent === "/" ? "" : parent}/${folder.name ?? ""}`;
  } catch (error) {
    // A folder this person cannot read (a drive they are not in) has no known path.
    const unreadable =
      error instanceof StorageSyncHttpError &&
      (error.status === 404 || isNoAccess(error));
    if (!unreadable) throw error;
  }
  cache.set(parentId, path);
  return path;
}

export type GoogleDrive = { id: string; name: string };

/**
 * Every Shared Drive this person is a member of. "limited" when the link may
 * not call drives.list (the "List all files" and drive.file links): the caller
 * then finds drives from the files and changes it can see. Any other failure,
 * a rate limit included, throws, so nothing is ever concluded from it.
 */
export async function listGoogleDrives({
  token,
  fetchFn = fetch,
  sleep,
}: {
  token: string;
  fetchFn?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}): Promise<{ kind: "all"; drives: GoogleDrive[] } | { kind: "limited" }> {
  const drives: GoogleDrive[] = [];
  let pageToken: string | undefined;
  try {
    do {
      const query = new URLSearchParams({
        pageSize: "100",
        fields: "nextPageToken,drives(id,name)",
        ...(pageToken ? { pageToken } : {}),
      });
      const list = await getJsonWithBackoff<{
        drives?: { id: string; name?: string }[];
        nextPageToken?: string;
      }>({ url: `${API}/drives?${query}`, token, fetchFn, sleep });
      for (const drive of list.drives ?? [])
        drives.push({ id: drive.id, name: drive.name ?? "" });
      pageToken = list.nextPageToken;
    } while (pageToken);
  } catch (error) {
    // "List all files" and drive.file links are refused with a permission reason.
    if (error instanceof StorageSyncHttpError && isNoAccess(error))
      return { kind: "limited" };
    throw error;
  }
  return { kind: "all", drives };
}

/** Asks for the drive's startPageToken: "lost" only for 404 or a refusal that is no rate limit. */
export async function probeGoogleDrive({
  token,
  driveId,
  fetchFn = fetch,
  sleep,
}: {
  token: string;
  driveId: string;
  fetchFn?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}): Promise<"reachable" | "lost"> {
  const query = new URLSearchParams({ supportsAllDrives: "true", driveId });
  try {
    await getJsonWithBackoff({
      url: `${API}/changes/startPageToken?${query}`,
      token,
      fetchFn,
      sleep,
    });
    return "reachable";
  } catch (error) {
    if (isDriveLost(error)) return "lost";
    throw error;
  }
}
