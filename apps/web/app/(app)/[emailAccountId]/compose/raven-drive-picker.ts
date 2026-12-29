import { EMAIL_ATTACHMENT_LIMITS } from "@inboxzero/email-editor/core";
import type {
  GetRavenDriveFilesResponse,
  RavenDriveFileItem,
} from "@/app/api/user/raven-drive/files/route";
import { fetchWithAccount } from "@/utils/fetch";

export const MAX_CONCURRENT_DRIVE_DOWNLOADS = 2;

/** A download that receives no new byte for this long is stopped. */
export const DRIVE_DOWNLOAD_STALL_MS = 30_000;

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
  | { status: "error"; folderId: string }
  | { status: "unavailable"; folderId: string; reason?: string };

export type RavenDriveFolderEvent =
  | { type: "load-start"; folderId: string }
  | {
      type: "load-success";
      folderId: string;
      items: RavenDriveFileItem[];
      nextMarker: string | null;
    }
  | { type: "load-error"; folderId: string }
  | { type: "load-unavailable"; folderId: string; reason?: string }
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
    case "load-unavailable":
      if (state.folderId !== event.folderId) return state;
      return {
        status: "unavailable",
        folderId: event.folderId,
        reason: event.reason,
      };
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
    throw await toRavenDriveResponseError(
      response,
      "Could not load files from Raven Drive.",
    );
  }
  return response.json();
}

export type RavenDriveErrorCode =
  | "too_large"
  | "unavailable"
  | "not_found"
  | "stalled"
  | "failed";

export class RavenDriveError extends Error {
  code: RavenDriveErrorCode;
  status?: number;
  serverMessage?: string;

  constructor(
    code: RavenDriveErrorCode,
    message: string,
    options?: { status?: number; serverMessage?: string },
  ) {
    super(message);
    this.name = "RavenDriveError";
    this.code = code;
    this.status = options?.status;
    this.serverMessage = options?.serverMessage;
  }
}

export function createConcurrencyLimiter(limit: number) {
  let active = 0;
  const queue: (() => void)[] = [];

  const next = () => {
    while (active < limit && queue.length > 0) {
      const run = queue.shift()!;
      run();
    }
  };

  return function schedule<T>(
    task: () => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    if (signal?.aborted) {
      return Promise.reject(createAbortError());
    }
    return new Promise<T>((resolve, reject) => {
      let started = false;
      const onAbort = () => {
        if (started) return;
        const index = queue.indexOf(run);
        if (index >= 0) queue.splice(index, 1);
        reject(createAbortError());
      };
      const run = () => {
        started = true;
        signal?.removeEventListener("abort", onAbort);
        if (signal?.aborted) {
          reject(createAbortError());
          next();
          return;
        }
        active += 1;
        task()
          .then(resolve, reject)
          .finally(() => {
            active -= 1;
            next();
          });
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      queue.push(run);
      next();
    });
  };
}

export async function downloadRavenDriveFile({
  signal,
  ...args
}: {
  emailAccountId: string;
  item: RavenDriveFileItem;
  signal?: AbortSignal;
  maxBytes?: number;
  onProgress?: (percent: number) => void;
}): Promise<File> {
  const stall = new AbortController();
  let stalled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const restartTimer = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      stalled = true;
      stall.abort();
    }, DRIVE_DOWNLOAD_STALL_MS);
  };
  const onCallerAbort = () => stall.abort();
  if (signal?.aborted) stall.abort();
  signal?.addEventListener("abort", onCallerAbort, { once: true });
  restartTimer();
  try {
    return await readRavenDriveFile({
      ...args,
      signal: stall.signal,
      onBytes: restartTimer,
    });
  } catch (error) {
    if (stalled && !signal?.aborted)
      throw new RavenDriveError(
        "stalled",
        `${args.item.name} stopped downloading.`,
      );
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onCallerAbort);
  }
}

async function readRavenDriveFile({
  emailAccountId,
  item,
  signal,
  maxBytes = EMAIL_ATTACHMENT_LIMITS.maxFileBytes,
  onProgress,
  onBytes,
}: {
  emailAccountId: string;
  item: RavenDriveFileItem;
  signal: AbortSignal;
  maxBytes?: number;
  onProgress?: (percent: number) => void;
  onBytes: () => void;
}): Promise<File> {
  if (typeof item.size === "number" && item.size > maxBytes) {
    throw new RavenDriveError(
      "too_large",
      `${item.name} is larger than 18 MB and wasn't attached.`,
    );
  }

  const response = await fetchWithAccount({
    url: `/api/user/raven-drive/files/${encodeURIComponent(item.id)}`,
    emailAccountId,
    init: { cache: "no-store", signal },
  });
  onBytes();
  if (!response.ok) {
    throw await toRavenDriveResponseError(
      response,
      `Could not attach ${item.name}.`,
    );
  }
  const headerContentType = response.headers
    .get("content-type")
    ?.split(";")[0]
    ?.trim();
  const contentLength = parseContentLength(
    response.headers.get("content-length"),
  );
  if (contentLength !== null && contentLength > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw new RavenDriveError(
      "too_large",
      `${item.name} is larger than 18 MB and wasn't attached.`,
    );
  }

  if (!response.body) {
    const blob = await response.blob();
    if (blob.size > maxBytes) {
      throw new RavenDriveError(
        "too_large",
        `${item.name} is larger than 18 MB and wasn't attached.`,
      );
    }
    const contentType =
      headerContentType || blob.type || "application/octet-stream";
    return new File([blob], item.name, { type: contentType });
  }

  const contentType = headerContentType || "application/octet-stream";
  const expectedBytes =
    contentLength ??
    (typeof item.size === "number" && item.size > 0 ? item.size : null);

  const reader = response.body.getReader();
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let totalBytes = 0;
  let lastPercent = -1;
  const onAbort = () => {
    reader.cancel().catch(() => undefined);
  };
  signal.addEventListener("abort", onAbort, { once: true });

  try {
    for (;;) {
      if (signal.aborted) {
        await reader.cancel().catch(() => undefined);
        throw createAbortError();
      }
      const { done, value } = await reader.read();
      if (signal.aborted) {
        throw createAbortError();
      }
      if (done) break;
      onBytes();
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new RavenDriveError(
          "too_large",
          `${item.name} is larger than 18 MB and wasn't attached.`,
        );
      }
      chunks.push(new Uint8Array(value));
      if (expectedBytes && onProgress) {
        const percent = Math.min(
          99,
          Math.round((totalBytes / expectedBytes) * 100),
        );
        if (percent !== lastPercent) {
          lastPercent = percent;
          onProgress(percent);
        }
      }
    }
  } finally {
    signal.removeEventListener("abort", onAbort);
    reader.releaseLock();
  }

  return new File(chunks, item.name, { type: contentType });
}

function parseContentLength(header: string | null) {
  if (!header) return null;
  const trimmed = header.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

function createAbortError() {
  return new DOMException("The operation was aborted.", "AbortError");
}

async function toRavenDriveResponseError(
  response: Response,
  fallbackMessage: string,
) {
  const serverMessage = await readRavenDriveErrorMessage(response);
  const { status } = response;
  if (status === 413) {
    return new RavenDriveError("too_large", serverMessage || fallbackMessage, {
      status,
      serverMessage,
    });
  }
  if (status === 403 || status === 503) {
    return new RavenDriveError(
      "unavailable",
      serverMessage || fallbackMessage,
      { status, serverMessage },
    );
  }
  if (status === 404) {
    return new RavenDriveError("not_found", serverMessage || fallbackMessage, {
      status,
      serverMessage,
    });
  }
  return new RavenDriveError("failed", serverMessage || fallbackMessage, {
    status,
    serverMessage,
  });
}

async function readRavenDriveErrorMessage(response: Response) {
  try {
    const body = (await response.json()) as { error?: unknown };
    if (typeof body?.error === "string" && body.error.trim()) {
      return body.error.trim();
    }
  } catch {
    // Non-JSON error bodies fall back to status-based messaging.
  }
  return;
}
