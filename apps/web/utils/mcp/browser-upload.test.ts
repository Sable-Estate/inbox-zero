import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

const {
  redisStore,
  pdsCall,
  putPart,
  renewPartUploadUrl,
  resolveDriveSpace,
  findExistingFile,
} = vi.hoisted(() => ({
  redisStore: new Map<string, unknown>(),
  pdsCall: vi.fn(),
  putPart: vi.fn(),
  renewPartUploadUrl: vi.fn(),
  resolveDriveSpace: vi.fn(),
  findExistingFile: vi.fn(),
}));

vi.mock("@/utils/redis", () => ({
  redis: {
    get: vi.fn(async (key: string) => redisStore.get(key) ?? null),
    set: vi.fn(
      async (key: string, value: unknown, options?: { nx?: boolean }) => {
        if (options?.nx && redisStore.has(key)) return null;
        redisStore.set(key, value);
        return "OK";
      },
    ),
    del: vi.fn(async (key: string) => {
      redisStore.delete(key);
    }),
    eval: vi.fn(async (script: string, keys: string[], args: string[]) => {
      const key = keys[0];
      const current = redisStore.get(key) as
        | {
            status?: string;
            uploadId?: string;
            completedParts?: number[];
          }
        | undefined;
      if (script.includes("-- op: upload-save")) {
        if (
          current &&
          current.status !== "creating" &&
          (current.status !== "uploaded" ||
            !args[2] ||
            current.uploadId !== args[2])
        )
          return 0;
        redisStore.set(key, JSON.parse(args[0]));
        return 1;
      }
      if (script.includes("-- op: upload-reset")) {
        if (current?.status !== "uploaded" || current.uploadId !== args[2])
          return 0;
        redisStore.set(key, JSON.parse(args[0]));
        return 1;
      }
      if (!current || current.status === "creating") return null;
      if (script.includes('entry["completedParts"]')) {
        if (current.uploadId !== args[2]) return null;
        const partNumber = Number(args[0]);
        if (!current.completedParts?.includes(partNumber))
          current.completedParts = [
            ...(current.completedParts || []),
            partNumber,
          ].sort((a, b) => a - b);
        redisStore.set(key, current);
        return current;
      }
      if (script.includes('entry["status"] = "uploaded"')) {
        if (current.uploadId !== args[1]) return null;
        current.status = "uploaded";
        redisStore.set(key, current);
        return current;
      }
      if (current.status !== "uploaded") return 0;
      redisStore.set(key, JSON.parse(args[0]));
      return 1;
    }),
  },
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
  redisStore.clear();
  vi.clearAllMocks();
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

    const record = redisStore.get(`pds-browser-upload:${created.uploadId}`) as {
      ledgerKey: string;
    };
    const ledger = redisStore.get(record.ledgerKey) as {
      completedParts: number[];
      status: string;
    };
    ledger.completedParts = [1, 2];
    await completeBrowserUpload({ ...twoParts, uploadId: created.uploadId });
    releasePart();
    await latePart;

    expect(ledger.status).toBe("uploaded");
    expect(ledger.completedParts).toEqual([1, 2]);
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
      const record = redisStore.get(`pds-browser-upload:${next.uploadId}`) as {
        ledgerKey: string;
      };
      const ledger = redisStore.get(record.ledgerKey) as { status: string };
      ledger.status = "uploaded";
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

  it("hashes the ordered part digest list", () => {
    expect(contentHashFromPartHashes(["a", "b"])).not.toBe(
      contentHashFromPartHashes(["b", "a"]),
    );
  });
});
