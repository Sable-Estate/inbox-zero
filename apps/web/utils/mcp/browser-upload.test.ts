import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { redis } from "@/utils/redis";
import {
  getUploadLedgerEntry,
  type UploadLedgerEntry,
} from "@/utils/mcp/upload-ledger";

vi.mock("@/utils/redis", async () => {
  const { createMemoryRedis } = await import("@/utils/__mocks__/memory-redis");
  return { redis: createMemoryRedis() };
});

const memory = redis as unknown as ReturnType<
  typeof import("@/utils/__mocks__/memory-redis").createMemoryRedis
>;
const {
  pdsCall,
  putPart,
  renewPartUploadUrl,
  resolveDriveSpace,
  findExistingFile,
} = vi.hoisted(() => ({
  pdsCall: vi.fn(),
  putPart: vi.fn(),
  renewPartUploadUrl: vi.fn(),
  resolveDriveSpace: vi.fn(),
  findExistingFile: vi.fn(),
}));

vi.mock("@/utils/mcp/pds", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/utils/mcp/pds")>()),
  pdsCall,
  putPart,
  renewPartUploadUrl,
  findExistingFile,
}));
vi.mock("@/utils/mcp/drive-folders", () => ({ resolveDriveSpace }));

import {
  completeBrowserUpload,
  contentHashFromPartHashes,
  createBrowserUpload,
  uploadBrowserPart,
} from "./browser-upload";

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never;
const config = {
  domainId: "made-up",
  accessKeyId: "made-up",
  accessKeySecret: "made-up",
  parentFileId: "root",
  endpoint: "https://drive.invalid",
  shareBaseUrl: "https://links.invalid/",
};
const testParts = [0, 1, 2, 3]
  .map(() => Buffer.alloc(8 * 1024 * 1024))
  .concat(Buffer.alloc(5));
const testHashes = testParts.map((part) =>
  createHash("sha256").update(part).digest("hex"),
);
const input = {
  userId: "person-one",
  emailAccountId: "mailbox-one",
  name: "example.bin",
  mimeType: "application/octet-stream",
  size: 4 * 8 * 1024 * 1024 + 5,
  partHashes: testHashes,
  logger,
  fetchFn: vi.fn() as unknown as typeof fetch,
};

beforeEach(() => {
  memory.store.clear();
  vi.clearAllMocks();
  vi.restoreAllMocks();
  resolveDriveSpace.mockResolvedValue({
    driveId: "space-one",
    driveConfig: config,
    fetchFn: input.fetchFn,
    spaceKind: "own",
  });
  pdsCall.mockImplementation(async (_config, path) => {
    if (path === "/v2/drive/get")
      return { used_size: 0, total_size: 100 * 1024 * 1024 };
    if (path === "/v2/file/create")
      return { file_id: "file-one", upload_id: "provider-upload" };
    return {};
  });
  putPart.mockResolvedValue(new Response(null, { status: 200 }));
  renewPartUploadUrl.mockResolvedValue("https://parts.invalid/signed");
});

describe("browser uploads", () => {
  it("resumes after part two, rejects wrong bytes, and never mixes same-sized files", async () => {
    const first = await createBrowserUpload(input);
    const part = async (partNumber: number) =>
      uploadBrowserPart({
        ...input,
        uploadId: first.uploadId,
        partNumber,
        content: testParts[partNumber - 1],
        partHash: testHashes[partNumber - 1],
      });
    await part(1);
    await part(2);

    const resumed = await createBrowserUpload(input);
    expect(resumed.completedParts).toEqual([1, 2]);
    await expect(
      uploadBrowserPart({
        ...input,
        uploadId: resumed.uploadId,
        partNumber: 3,
        content: Buffer.from("wrong"),
        partHash: testHashes[2],
      }),
    ).rejects.toThrow("Part content does not match");
    for (const partNumber of [3, 4, 5]) {
      await uploadBrowserPart({
        ...input,
        uploadId: resumed.uploadId,
        partNumber,
        content: testParts[partNumber - 1],
        partHash: testHashes[partNumber - 1],
      });
    }
    expect(putPart).toHaveBeenCalledTimes(5);

    const other = await createBrowserUpload({
      ...input,
      partHashes: testHashes.map((_, index) =>
        index === 0 ? "f".repeat(64) : testHashes[index],
      ),
    });
    expect(other.uploadId).not.toBe(first.uploadId);
  });

  it("merges concurrently finished parts without losing either one", async () => {
    const created = await createBrowserUpload(input);
    await Promise.all(
      [1, 2].map((partNumber) =>
        uploadBrowserPart({
          ...input,
          uploadId: created.uploadId,
          partNumber,
          content: testParts[partNumber - 1],
          partHash: testHashes[partNumber - 1],
        }),
      ),
    );
    const resumed = await createBrowserUpload(input);
    expect(resumed.completedParts).toEqual([1, 2]);
  });

  it("keeps completion and parts when a late part finishes after completion", async () => {
    const twoParts = {
      ...input,
      size: testParts[0].length + testParts[4].length,
      partHashes: [testHashes[0], testHashes[4]],
    };
    const created = await createBrowserUpload(twoParts);
    await uploadBrowserPart({
      ...twoParts,
      uploadId: created.uploadId,
      partNumber: 1,
      content: testParts[0],
      partHash: testHashes[0],
    });
    let releasePart!: () => void;
    const partBlocked = new Promise<void>((resolve) => {
      releasePart = resolve;
    });
    putPart.mockImplementationOnce(async () => {
      await partBlocked;
      return new Response(null, { status: 200 });
    });
    const latePart = uploadBrowserPart({
      ...twoParts,
      uploadId: created.uploadId,
      partNumber: 2,
      content: testParts[4],
      partHash: testHashes[4],
    });
    await vi.waitFor(() => expect(putPart).toHaveBeenCalledTimes(2));

    const record = storedValue(`pds-browser-upload:${created.uploadId}`) as {
      ledgerKey: string;
    };
    const ledger = storedValue(record.ledgerKey) as {
      completedParts: number[];
      status: string;
    };
    ledger.completedParts = [1, 2];
    memory.store.set(record.ledgerKey, JSON.stringify(ledger));
    await completeBrowserUpload({ ...twoParts, uploadId: created.uploadId });
    releasePart();
    await latePart;

    expect(storedValue(record.ledgerKey)).toMatchObject({
      status: "uploaded",
      completedParts: [1, 2],
    });
  });

  it("checks ownership and space again for every request", async () => {
    const created = await createBrowserUpload(input);
    await expect(
      uploadBrowserPart({
        ...input,
        userId: "person-two",
        uploadId: created.uploadId,
        partNumber: 1,
        content: Buffer.alloc(8 * 1024 * 1024),
        partHash: "a".repeat(64),
      }),
    ).rejects.toThrow("Upload not found");
    resolveDriveSpace.mockRejectedValueOnce(new Error("membership ended"));
    await expect(
      uploadBrowserPart({
        ...input,
        uploadId: created.uploadId,
        partNumber: 1,
        content: Buffer.alloc(8 * 1024 * 1024),
        partHash: "a".repeat(64),
      }),
    ).rejects.toThrow("membership ended");
  });

  it("supports empty files, capacity failures, and idempotent completion", async () => {
    const empty = await createBrowserUpload({
      ...input,
      size: 0,
      partHashes: [createHash("sha256").update("").digest("hex")],
    });
    await uploadBrowserPart({
      ...input,
      uploadId: empty.uploadId,
      partNumber: 1,
      content: Buffer.alloc(0),
      partHash: empty.partHashes[0],
    });
    expect(
      (await completeBrowserUpload({ ...input, uploadId: empty.uploadId }))
        .fileId,
    ).toBe("file-one");
    expect(
      (await completeBrowserUpload({ ...input, uploadId: empty.uploadId }))
        .fileId,
    ).toBe("file-one");
    pdsCall.mockImplementation(async (_config, path) => {
      if (path === "/v2/file/get")
        return { file_id: "file-one", size: 0, parent_file_id: "root" };
      return {};
    });
    const repeated = await createBrowserUpload({
      ...input,
      size: 0,
      partHashes: empty.partHashes,
    });
    expect(repeated.status).toBe("uploaded");
    await expect(
      completeBrowserUpload({ ...input, uploadId: repeated.uploadId }),
    ).resolves.toMatchObject({ fileId: "file-one" });

    pdsCall.mockImplementationOnce(async () => ({
      used_size: 1000,
      total_size: 1000,
    }));
    await expect(
      createBrowserUpload({ ...input, size: 5, partHashes: ["a".repeat(64)] }),
    ).rejects.toThrow("not enough room");
  });

  it("recovers a completed file when the complete response is lost", async () => {
    const created = await createBrowserUpload(input);
    for (let partNumber = 1; partNumber <= testParts.length; partNumber++) {
      await uploadBrowserPart({
        ...input,
        uploadId: created.uploadId,
        partNumber,
        content: testParts[partNumber - 1],
        partHash: testHashes[partNumber - 1],
      });
    }
    pdsCall.mockImplementation(async (_config, path) => {
      if (path === "/v2/file/complete") throw new Error("response lost");
      return {};
    });
    findExistingFile.mockResolvedValue({
      fileId: "file-one",
      size: input.size,
    });

    await expect(
      completeBrowserUpload({ ...input, uploadId: created.uploadId }),
    ).resolves.toMatchObject({ fileId: "file-one" });
    await expect(
      completeBrowserUpload({ ...input, uploadId: created.uploadId }),
    ).resolves.toMatchObject({ fileId: "file-one" });
  });

  it("uploads anew when the previous file was moved, trashed, or has the wrong size", async () => {
    const small = { ...input, size: 5, partHashes: [testHashes[4]] };
    const first = await createBrowserUpload(small);
    await uploadBrowserPart({
      ...small,
      uploadId: first.uploadId,
      partNumber: 1,
      content: testParts[4],
      partHash: testHashes[4],
    });
    await completeBrowserUpload({ ...small, uploadId: first.uploadId });

    for (const existing of [
      { file_id: "file-one", size: 5, parent_file_id: "other" },
      { file_id: "file-one", size: 5, parent_file_id: "root", trashed: true },
      { file_id: "file-one", size: 4, parent_file_id: "root" },
      {
        file_id: "file-one",
        size: 5,
        parent_file_id: "root",
        status: "uploading",
      },
    ]) {
      pdsCall.mockImplementation(async (_config, path) => {
        if (path === "/v2/file/get") return existing;
        if (path === "/v2/drive/get")
          return { used_size: 0, total_size: 100 * 1024 * 1024 };
        if (path === "/v2/file/create")
          return { file_id: "file-new", upload_id: "provider-upload-new" };
        return {};
      });
      await expect(createBrowserUpload(small)).resolves.toMatchObject({
        status: "uploading",
        completedParts: [],
      });
      const next = await createBrowserUpload(small);
      const record = storedValue(`pds-browser-upload:${next.uploadId}`) as {
        ledgerKey: string;
      };
      const ledger = storedValue(record.ledgerKey) as { status: string };
      ledger.status = "uploaded";
      memory.store.set(record.ledgerKey, JSON.stringify(ledger));
    }
  });

  it("allows only one replacement when an uploaded file is stale", async () => {
    const small = { ...input, size: 5, partHashes: [testHashes[4]] };
    const first = await createBrowserUpload(small);
    await uploadBrowserPart({
      ...small,
      uploadId: first.uploadId,
      partNumber: 1,
      content: testParts[4],
      partHash: testHashes[4],
    });
    await completeBrowserUpload({ ...small, uploadId: first.uploadId });
    let creates = 0;
    pdsCall.mockImplementation(async (_config, path) => {
      if (path === "/v2/file/get")
        return {
          file_id: "file-one",
          size: 5,
          parent_file_id: "other",
        };
      if (path === "/v2/drive/get")
        return { used_size: 0, total_size: 100 * 1024 * 1024 };
      if (path === "/v2/file/create") {
        creates++;
        return { file_id: "file-new", upload_id: "provider-upload-new" };
      }
      return {};
    });

    const attempts = await Promise.allSettled([
      createBrowserUpload(small),
      createBrowserUpload(small),
    ]);
    expect(
      attempts.filter(({ status }) => status === "fulfilled"),
    ).toHaveLength(1);
    expect(attempts.filter(({ status }) => status === "rejected")).toHaveLength(
      1,
    );
    expect(creates).toBe(1);
  });

  it("refuses parts and completion when the ledger belongs to another upload", async () => {
    const created = await createBrowserUpload(input);
    const record = storedValue(`pds-browser-upload:${created.uploadId}`) as {
      ledgerKey: string;
    };
    const other: UploadLedgerEntry = {
      fileId: "other-file",
      uploadId: "other-upload",
      size: input.size,
      completedParts: [1, 2, 3, 4, 5],
      status: "uploading",
    };
    memory.store.set(record.ledgerKey, JSON.stringify(other));

    await expect(
      uploadBrowserPart({
        ...input,
        uploadId: created.uploadId,
        partNumber: 1,
        content: testParts[0],
        partHash: testHashes[0],
      }),
    ).rejects.toThrow("Upload not found.");
    await expect(
      completeBrowserUpload({ ...input, uploadId: created.uploadId }),
    ).rejects.toThrow("Upload not found.");
    expect(await getUploadLedgerEntry(record.ledgerKey)).toEqual(other);
    expect(putPart).not.toHaveBeenCalled();
    expect(pdsCall).not.toHaveBeenCalledWith(
      expect.anything(),
      "/v2/file/complete",
      expect.anything(),
      expect.anything(),
      expect.anything(),
    );
  });

  it("rejects a lost first save without removing the other placeholder", async () => {
    const foreign = { status: "creating", token: "other-attempt" };
    const realEval = memory.eval.bind(memory);
    vi.spyOn(memory, "eval").mockImplementation(async (script, keys, args) => {
      if (script.startsWith("-- op: upload-save"))
        memory.store.set(keys[0]!, JSON.stringify(foreign));
      return realEval(script, keys, args);
    });
    await expect(createBrowserUpload(input)).rejects.toThrow(
      "already being uploaded",
    );
    expect([...memory.store.values()]).toContain(JSON.stringify(foreign));
  });

  it("refuses a browser record without its provider upload id", async () => {
    const created = await createBrowserUpload(input);
    const key = `pds-browser-upload:${created.uploadId}`;
    const record = storedValue(key) as Record<string, unknown>;
    record.upload_id = undefined;
    memory.store.set(key, JSON.stringify(record));
    await expect(
      completeBrowserUpload({ ...input, uploadId: created.uploadId }),
    ).rejects.toThrow("Upload not found.");
  });

  it("cleans only its reservation when Redis fails while reserving", async () => {
    const realEval = memory.eval.bind(memory);
    vi.spyOn(memory, "eval").mockImplementation(async (script, keys, args) => {
      if (script.startsWith("-- op: upload-reserve"))
        throw new Error("made-up outage");
      return realEval(script, keys, args);
    });
    await expect(createBrowserUpload(input)).rejects.toThrow("made-up outage");
    expect(memory.store.size).toBe(0);
  });

  it("does not write into an empty key after sending a part", async () => {
    const created = await createBrowserUpload(input);
    const record = storedValue(`pds-browser-upload:${created.uploadId}`) as {
      ledgerKey: string;
    };
    putPart.mockImplementationOnce(async () => {
      memory.store.delete(record.ledgerKey);
      return new Response(null, { status: 200 });
    });
    await expect(
      uploadBrowserPart({
        ...input,
        uploadId: created.uploadId,
        partNumber: 1,
        content: testParts[0],
        partHash: testHashes[0],
      }),
    ).rejects.toThrow("Upload not found.");
    expect(memory.store.has(record.ledgerKey)).toBe(false);
  });

  it("returns its file when the record is lost after provider completion", async () => {
    const created = await createBrowserUpload(input);
    const record = storedValue(`pds-browser-upload:${created.uploadId}`) as {
      ledgerKey: string;
    };
    const ledger = storedValue(record.ledgerKey) as UploadLedgerEntry;
    ledger.completedParts = [1, 2, 3, 4, 5];
    memory.store.set(record.ledgerKey, JSON.stringify(ledger));
    pdsCall.mockImplementation(async (_config, path) => {
      if (path === "/v2/file/complete") memory.store.delete(record.ledgerKey);
      return {};
    });
    await expect(
      completeBrowserUpload({ ...input, uploadId: created.uploadId }),
    ).resolves.toMatchObject({ fileId: "file-one" });
  });

  it("allows only one completed file for two simultaneous uploads", async () => {
    const small = { ...input, size: 5, partHashes: [testHashes[4]] };
    const attempts = await Promise.allSettled([
      createBrowserUpload(small),
      createBrowserUpload(small),
    ]);
    const created = attempts.find((attempt) => attempt.status === "fulfilled");
    if (created?.status !== "fulfilled") throw new Error("No upload started");
    await uploadBrowserPart({
      ...small,
      uploadId: created.value.uploadId,
      partNumber: 1,
      content: testParts[4],
      partHash: testHashes[4],
    });
    await expect(
      completeBrowserUpload({ ...small, uploadId: created.value.uploadId }),
    ).resolves.toMatchObject({ fileId: "file-one" });
    expect(attempts.filter(({ status }) => status === "rejected")).toHaveLength(
      1,
    );
    expect(
      pdsCall.mock.calls.filter(([, path]) => path === "/v2/file/create"),
    ).toHaveLength(1);
  });

  it("hashes the ordered part digest list", () => {
    expect(contentHashFromPartHashes(["a", "b"])).not.toBe(
      contentHashFromPartHashes(["b", "a"]),
    );
  });
});

function storedValue(key: string): unknown {
  return JSON.parse(memory.store.get(key)!);
}
