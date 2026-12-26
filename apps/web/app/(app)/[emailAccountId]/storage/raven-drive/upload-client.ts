import { useSyncExternalStore } from "react";
import { PDS_PART_BYTES } from "@/utils/mcp/pds-browser";
import { EMAIL_ACCOUNT_HEADER } from "@/utils/config";

export type UploadJob = {
  id: string;
  name: string;
  files: File[];
  status: "hashing" | "uploading" | "done" | "failed" | "cancelled";
  progress: number;
  completedFiles: number;
  totalFiles: number;
  retry?: () => void;
};

let uploadJobs: UploadJob[] = [];
const listeners = new Set<() => void>();

function publishJobs() {
  uploadJobs = [...uploadJobs];
  listeners.forEach((listener) => listener());
}

export function useUploadJobs() {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => uploadJobs,
    () => [],
  );
}

let uploadGeneration = 0;

export function cancelAllUploads() {
  uploadGeneration++;
}

export async function uploadFiles({
  files,
  folderId,
  spaceId,
  emailAccountId,
  onFolder,
}: {
  files: File[];
  folderId: string;
  spaceId?: string;
  emailAccountId: string;
  onFolder: (name: string, parentFolderId: string) => Promise<string>;
}) {
  const generation = uploadGeneration;
  const job: UploadJob = {
    id: crypto.randomUUID(),
    name: files.length === 1 ? files[0].name : "Folder upload",
    files,
    status: "hashing",
    progress: 0,
    completedFiles: 0,
    totalFiles: files.length,
  };
  uploadJobs = uploadJobs.filter((item) => item.status !== "done");
  uploadJobs.push(job);
  const publish = () => publishJobs();
  job.retry = () =>
    uploadFiles({ files, folderId, spaceId, emailAccountId, onFolder });
  const folderCache = new Map<string, string>();
  publish();
  let next = 0;
  const worker = async () => {
    while (next < files.length) {
      if (generation !== uploadGeneration) {
        job.status = "cancelled";
        publish();
        return;
      }
      const file = files[next++];
      await uploadOne(file);
      job.completedFiles++;
      publish();
    }
  };
  const uploadOne = async (file: File) => {
    const parent = await parentFor(file, folderId, folderCache, onFolder);
    const partHashes: string[] = [];
    for (
      let offset = 0;
      offset < Math.max(1, file.size);
      offset += PDS_PART_BYTES
    ) {
      const bytes = await file
        .slice(offset, Math.min(offset + PDS_PART_BYTES, file.size))
        .arrayBuffer();
      partHashes.push(hex(await crypto.subtle.digest("SHA-256", bytes)));
    }
    job.status = "uploading";
    publish();
    const started = await request<{
      uploadId: string;
      completedParts: number[];
      status: string;
    }>("/api/user/raven-drive/uploads", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        [EMAIL_ACCOUNT_HEADER]: emailAccountId,
      },
      body: JSON.stringify({
        spaceId,
        folderId: parent,
        name: file.name,
        size: file.size,
        mimeType: file.type || "application/octet-stream",
        partHashes,
      }),
    });
    if (started.status !== "uploaded") {
      const done = new Set(started.completedParts);
      for (let index = 0; index < partHashes.length; index++) {
        if (done.has(index + 1)) continue;
        if (generation !== uploadGeneration)
          throw new Error("Upload cancelled");
        await withRetry(() =>
          request(`/api/user/raven-drive/uploads/${started.uploadId}`, {
            method: "PUT",
            headers: {
              "x-part-number": String(index + 1),
              "x-part-sha256": partHashes[index],
              [EMAIL_ACCOUNT_HEADER]: emailAccountId,
            },
            body: file.slice(
              index * PDS_PART_BYTES,
              Math.min((index + 1) * PDS_PART_BYTES, file.size),
            ),
          }),
        );
        job.progress = Math.round(
          ((job.completedFiles + (index + 1) / partHashes.length) /
            job.totalFiles) *
            100,
        );
        publish();
      }
      await withRetry(() =>
        request(`/api/user/raven-drive/uploads/${started.uploadId}`, {
          method: "POST",
          headers: { [EMAIL_ACCOUNT_HEADER]: emailAccountId },
        }),
      );
    }
  };
  try {
    await Promise.all(
      Array.from({ length: Math.min(3, files.length) }, worker),
    );
    if (job.status !== "cancelled") {
      job.status = "done";
      job.progress = 100;
    }
    publish();
  } catch {
    if (job.status !== "cancelled") job.status = "failed";
    publish();
  }
}

async function parentFor(
  file: File,
  root: string,
  cache: Map<string, string>,
  onFolder: (name: string, parentFolderId: string) => Promise<string>,
) {
  const relative = (file as File & { webkitRelativePath?: string })
    .webkitRelativePath;
  const parts = relative?.split("/").filter(Boolean).slice(0, -1) ?? [];
  let parent = root;
  let path = "";
  for (const name of parts) {
    path += `/${name}`;
    const existing = cache.get(path);
    if (existing) parent = existing;
    else {
      parent = await onFolder(name, parent);
      cache.set(path, parent);
    }
  }
  return parent;
}

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, init);
  if (!response.ok) throw new Error("Upload request failed");
  return response.json();
}

async function withRetry(run: () => Promise<unknown>) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await run();
    } catch (error) {
      if (attempt >= 3) throw error;
      await new Promise((resolve) => setTimeout(resolve, 500 * 2 ** attempt));
    }
  }
}

function hex(digest: ArrayBuffer) {
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}
