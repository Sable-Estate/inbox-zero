// @vitest-environment jsdom

import { renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { cancelUpload, uploadFiles, useUploadJobs } from "./upload-client";

const fetchMock = vi.fn();

if (!Blob.prototype.arrayBuffer) {
  Object.defineProperty(Blob.prototype, "arrayBuffer", {
    configurable: true,
    value(this: Blob) {
      return new Promise<ArrayBuffer>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result as ArrayBuffer);
        reader.onerror = () => reject(reader.error);
        reader.readAsArrayBuffer(this);
      });
    },
  });
}

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});

describe("browser upload client", () => {
  it("sends only missing parts and completes once", async () => {
    const file = new File(["made-up"], "example.txt", { type: "text/plain" });
    const requests: RequestInit[] = [];
    fetchMock.mockImplementation(async (url: string, init: RequestInit) => {
      requests.push(init);
      if (url.endsWith("/uploads"))
        return json({
          uploadId: crypto.randomUUID(),
          completedParts: [1],
          status: "uploading",
        });
      return json({ fileId: "file-one" });
    });
    await uploadFiles(base([file]));
    expect(requests).toHaveLength(2);
    expect(requests[1].method).toBe("POST");
  });

  it("keeps subfolders and reuses folder ids when a folder is sent twice", async () => {
    const first = new File(["one"], "one.txt") as File & {
      webkitRelativePath?: string;
    };
    const second = new File(["two"], "two.txt") as File & {
      webkitRelativePath?: string;
    };
    first.webkitRelativePath = "top/nested/one.txt";
    second.webkitRelativePath = "top/nested/two.txt";
    const onFolder = vi.fn(async (name: string) => `folder-${name}`);
    fetchMock.mockImplementation(async (url: string) =>
      json(
        url.endsWith("/uploads")
          ? {
              uploadId: crypto.randomUUID(),
              completedParts: [],
              status: "uploaded",
            }
          : {},
      ),
    );
    await uploadFiles({ ...base([first, second]), onFolder });
    await uploadFiles({ ...base([first, second]), onFolder });
    expect(onFolder.mock.calls.map(([name]) => name)).toEqual([
      "top",
      "nested",
      "top",
      "nested",
    ]);
    const createCalls = fetchMock.mock.calls.filter(([url]) =>
      String(url).endsWith("/uploads"),
    );
    expect(createCalls).toHaveLength(4);
    expect(
      createCalls.map(([, init]) => JSON.parse(String(init?.body)).folderId),
    ).toEqual([
      "folder-nested",
      "folder-nested",
      "folder-nested",
      "folder-nested",
    ]);
  });

  it("cancels only its own requests and never completes the cancelled file", async () => {
    const file = new File(["made-up"], "example.txt");
    fetchMock.mockImplementation(async (url: string, init: RequestInit) => {
      if (url.endsWith("/uploads"))
        return json({
          uploadId: crypto.randomUUID(),
          completedParts: [],
          status: "uploading",
        });
      if (init.method === "PUT")
        return new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () =>
            reject(new DOMException("Cancelled", "AbortError")),
          );
        });
      return json({ fileId: "unexpected" });
    });
    const { result } = renderHook(() => useUploadJobs());
    const uploading = uploadFiles(base([file]));
    await vi.waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        expect.stringMatching(/uploads\//),
        expect.objectContaining({ method: "PUT" }),
      ),
    );
    cancelUpload(result.current.at(-1)!.id);
    await uploading;
    expect(result.current.at(-1)?.status).toBe("cancelled");
    expect(
      fetchMock.mock.calls.some(
        ([, init]) =>
          init?.method === "POST" && !String(init.body).includes("partHashes"),
      ),
    ).toBe(false);
  });

  it("names several loose files by their count", async () => {
    const files = [new File(["a"], "a.txt"), new File(["b"], "b.txt")];
    fetchMock.mockImplementation(async () =>
      json({
        uploadId: crypto.randomUUID(),
        completedParts: [1],
        status: "uploaded",
      }),
    );
    const { result } = renderHook(() => useUploadJobs());
    await uploadFiles(base(files));
    expect(result.current.at(-1)?.name).toBe("2 files");
  });
});

function base(files: File[]) {
  return {
    files,
    folderId: "root",
    emailAccountId: "mailbox-one",
    onFolder: vi.fn(async () => "folder-one"),
  };
}

function json(value: unknown) {
  return new Response(JSON.stringify(value), { status: 200 });
}
