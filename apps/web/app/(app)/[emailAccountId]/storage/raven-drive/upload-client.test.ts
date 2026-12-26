// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from "vitest";
import { uploadFiles } from "./upload-client";

const fetchMock = vi.fn();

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
    expect(
      fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/uploads")),
    ).toHaveLength(4);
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
