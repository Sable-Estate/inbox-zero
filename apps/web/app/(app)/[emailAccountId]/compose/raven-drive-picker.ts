import type {
  GetRavenDriveFilesResponse,
  RavenDriveFileItem,
} from "@/app/api/user/raven-drive/files/route";
import { fetchWithAccount } from "@/utils/fetch";

export type RavenDriveFolderCrumb = {
  id: string;
  name: string;
};

export type RavenDrivePageState =
  | { status: "idle" }
  | { status: "loading-more" }
  | { status: "more-error" };

export type RavenDriveFolderState =
  | { status: "loading"; folderId: string }
  | {
      status: "ready";
      folderId: string;
      items: RavenDriveFileItem[];
      nextMarker: string | null;
      pageState: RavenDrivePageState;
    }
  | { status: "error"; folderId: string };

export type RavenDriveFolderEvent =
  | { type: "load-start"; folderId: string }
  | {
      type: "load-success";
      folderId: string;
      items: RavenDriveFileItem[];
      nextMarker: string | null;
    }
  | { type: "load-error"; folderId: string }
  | { type: "load-more-start"; folderId: string }
  | {
      type: "load-more-success";
      folderId: string;
      items: RavenDriveFileItem[];
      nextMarker: string | null;
    }
  | { type: "load-more-error"; folderId: string };

export function reduceRavenDriveFolderState(
  state: RavenDriveFolderState,
  event: RavenDriveFolderEvent,
): RavenDriveFolderState {
  switch (event.type) {
    case "load-start":
      return { status: "loading", folderId: event.folderId };
    case "load-success":
      if (state.folderId !== event.folderId) return state;
      return {
        status: "ready",
        folderId: event.folderId,
        items: event.items,
        nextMarker: event.nextMarker,
        pageState: { status: "idle" },
      };
    case "load-error":
      if (state.folderId !== event.folderId) return state;
      return { status: "error", folderId: event.folderId };
    case "load-more-start":
      if (state.status !== "ready" || state.folderId !== event.folderId)
        return state;
      return { ...state, pageState: { status: "loading-more" } };
    case "load-more-success": {
      if (state.status !== "ready" || state.folderId !== event.folderId)
        return state;
      const seen = new Set(state.items.map((item) => item.id));
      const appended = event.items.filter((item) => !seen.has(item.id));
      return {
        ...state,
        items: [...state.items, ...appended],
        nextMarker: event.nextMarker,
        pageState: { status: "idle" },
      };
    }
    case "load-more-error":
      if (state.status !== "ready" || state.folderId !== event.folderId)
        return state;
      return { ...state, pageState: { status: "more-error" } };
  }
}

export function filterAndOrderDriveItems(
  items: RavenDriveFileItem[],
  query: string,
) {
  const normalized = query.trim().toLowerCase();
  const matched = normalized
    ? items.filter((item) => item.name.toLowerCase().includes(normalized))
    : items;
  const folders: RavenDriveFileItem[] = [];
  const files: RavenDriveFileItem[] = [];
  for (const item of matched) {
    if (item.kind === "folder") folders.push(item);
    else files.push(item);
  }
  return [...folders, ...files];
}

export function formatDriveFileSize(size: number | undefined) {
  if (size === undefined || !Number.isFinite(size) || size < 0) return null;
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${Math.ceil(size / 1024)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatDriveUpdatedDate(
  updatedAt: string | undefined,
  locale: string,
) {
  if (!updatedAt) return null;
  const date = new Date(updatedAt);
  if (Number.isNaN(date.getTime())) return null;
  return date.toLocaleDateString(locale, {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
}

export async function fetchRavenDriveFolderPage({
  emailAccountId,
  folderId,
  marker,
  signal,
}: {
  emailAccountId: string;
  folderId: string;
  marker?: string;
  signal?: AbortSignal;
}): Promise<GetRavenDriveFilesResponse> {
  const params = new URLSearchParams();
  if (folderId && folderId !== "root") params.set("folderId", folderId);
  if (marker) params.set("marker", marker);
  const query = params.toString();
  const url = query
    ? `/api/user/raven-drive/files?${query}`
    : "/api/user/raven-drive/files";

  const response = await fetchWithAccount({
    url,
    emailAccountId,
    init: { cache: "no-store", signal },
  });
  if (!response.ok) {
    throw new Error("Could not load files from Raven Drive.");
  }
  return response.json();
}

export async function downloadRavenDriveFile({
  emailAccountId,
  item,
  signal,
}: {
  emailAccountId: string;
  item: RavenDriveFileItem;
  signal?: AbortSignal;
}): Promise<File> {
  const response = await fetchWithAccount({
    url: `/api/user/raven-drive/files/${encodeURIComponent(item.id)}`,
    emailAccountId,
    init: { cache: "no-store", signal },
  });
  if (!response.ok) {
    throw new Error(`Could not attach ${item.name}.`);
  }
  const blob = await response.blob();
  const contentType =
    response.headers.get("content-type")?.split(";")[0]?.trim() ||
    blob.type ||
    "application/octet-stream";
  return new File([blob], item.name, { type: contentType });
}
