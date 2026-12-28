import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMemoryRedis } from "@/utils/__mocks__/memory-redis";
import { createScopedLogger } from "@/utils/logger";
import { wopiFileRef } from "@/utils/collabora/token";
import { getLock, takeLock } from "@/utils/collabora/lock";
import { z } from "zod";
import {
  updateDriveFileForMcp,
  updateDriveFileInputShape,
} from "./drive-update-file";
import { PDS_MAX_FILE_BYTES } from "./pds";

const fetchMock = vi.hoisted(() => vi.fn());
vi.mock("@/utils/mcp/safe-fetch", () => ({
  safePublicFetch: (...args: unknown[]) => fetchMock(...args),
}));

const h = vi.hoisted(() => ({
  refuse: null as null | string,
  memory: null as unknown,
  editor: true,
  calls: [] as { url: string; body?: Record<string, unknown> }[],
  onCreate: null as null | (() => Promise<void>),
  changeAfterUpload: false,
  uploaded: false,
}));
vi.mock("@/utils/redis", () => ({
  get redis() {
    return h.memory;
  },
}));
vi.mock("@/utils/collabora/config", async (original) => ({
  ...(await original<typeof import("@/utils/collabora/config")>()),
  getCollaboraConfig: () =>
    h.editor
      ? { publicUrl: "https://e.test", internalUrl: "https://e.test" }
      : null,
}));
vi.mock("@/utils/mcp/drive-folders", () => ({
  resolveDriveSpace: async () => ({
    emailAccount: { id: "acct-1", email: "a@example.test" },
    driveId: "drive-1",
    spaceKind: "own",
    driveConfig: {
      domainId: "d",
      apiKey: "k",
      parentFileId: "root",
      endpoint: "https://drive.example.test",
      shareBaseUrl: "https://s/",
    },
    fetchFn: async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith("https://upload.example.test")) {
        h.calls.push({ url: "PUT" });
        h.uploaded = true;
        return new Response("");
      }
      const body = JSON.parse(String(init!.body));
      h.calls.push({ url: new URL(url).pathname, body });
      if (url.endsWith("/v2/file/get"))
        return Response.json({
          file_id: "f1",
          name: "plan.docx",
          type: "file",
          parent_file_id: "folder-9",
          updated_at:
            h.uploaded && h.changeAfterUpload
              ? "2026-12-27T09:00:00.000Z"
              : "2026-12-27T10:00:00.000Z",
        });
      if (h.refuse && url.endsWith(h.refuse))
        return new Response("no", { status: 403 });
      if (url.endsWith("/v2/file/create")) await h.onCreate?.();
      if (url.endsWith("/v2/file/create"))
        return Response.json({
          upload_id: "u",
          part_info_list: [
            { part_number: 1, upload_url: "https://upload.example.test/1" },
          ],
        });
      return Response.json({ name: "plan.docx", size: 5 });
    },
  }),
}));

const logger = createScopedLogger("test");
const base = { userId: "u1", fileId: "f1", logger };

describe("updateDriveFileForMcp", () => {
  beforeEach(() => {
    h.memory = createMemoryRedis();
    h.onCreate = null;
    h.editor = true;
    h.calls = [];
    h.changeAfterUpload = false;
    h.uploaded = false;
    h.refuse = null;
  });

  it("refuses base64 content longer than save_to_drive allows, before decoding", () => {
    const schema = z.object(updateDriveFileInputShape);
    const tooLong = "A".repeat(Math.ceil((PDS_MAX_FILE_BYTES * 4) / 3) + 100);
    expect(
      schema.safeParse({ fileId: "f1", contentBase64: tooLong }).success,
    ).toBe(false);
    expect(
      schema.safeParse({ fileId: "f1", contentBase64: "aGk=" }).success,
    ).toBe(true);
  });

  it("holds the lock for two minutes", async () => {
    const ref = wopiFileRef("drive-1", "f1");
    let ttl = 0;
    h.onCreate = async () => {
      ttl =
        (h.memory as { ttls: Map<string, number> }).ttls.get(
          `wopi-lock:${ref}`,
        ) ?? 0;
    };
    await updateDriveFileForMcp({
      ...base,
      contentBase64: Buffer.from("hello").toString("base64"),
    });
    expect(ttl).toBe(120);
  });

  it("writes nothing when somebody opened the file in the editor during the write", async () => {
    const ref = wopiFileRef("drive-1", "f1");
    h.onCreate = async () => {
      (h.memory as { store: Map<string, string> }).store.set(
        `wopi-lock:${ref}`,
        "lock-b",
      );
    };
    const result = await updateDriveFileForMcp({
      ...base,
      contentBase64: Buffer.from("hello").toString("base64"),
    });
    expect(result).toMatchObject({ updated: false });
    expect(h.calls.some((c) => c.url === "/v2/file/complete")).toBe(false);
    expect(await getLock(ref)).toBe("lock-b");
  });

  it("renews its lock while it writes", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const ref = wopiFileRef("drive-1", "f1");
      const memory = h.memory as { ttls: Map<string, number> };
      let renewed = 0;
      h.onCreate = async () => {
        memory.ttls.set(`wopi-lock:${ref}`, 5);
        vi.advanceTimersByTime(31_000);
        for (let i = 0; i < 20; i++) await Promise.resolve();
        renewed = memory.ttls.get(`wopi-lock:${ref}`) ?? 0;
      };
      await updateDriveFileForMcp({
        ...base,
        contentBase64: Buffer.from("hello").toString("base64"),
      });
      expect(renewed).toBe(120);
    } finally {
      vi.useRealTimers();
    }
  });

  it("writes nothing and says so when the file changed during the write", async () => {
    h.changeAfterUpload = true;
    const result = await updateDriveFileForMcp({
      ...base,
      contentBase64: Buffer.from("hello").toString("base64"),
    });
    expect(result.updated).toBe(false);
    expect(h.calls.some((c) => c.url === "/v2/file/complete")).toBe(false);
    expect(await getLock(wopiFileRef("drive-1", "f1"))).toBeNull();
  });

  it("saves new content as a new version of the same file and gives both addresses", async () => {
    const result = await updateDriveFileForMcp({
      ...base,
      contentBase64: Buffer.from("hello").toString("base64"),
    });
    expect(result.updated).toBe(true);
    expect(
      h.calls.find((c) => c.url === "/v2/file/create")?.body,
    ).toMatchObject({ file_id: "f1", size: 5 });
    if (!result.updated) throw new Error("not updated");
    expect(result.driveUrl).toContain("/acct-1/storage/raven-drive?");
    expect(result.driveUrl).toContain("file=f1");
    expect(result.editUrl).toContain("/acct-1/storage/raven-drive/edit/f1");
  });

  it("leaves out the edit page without the editor", async () => {
    h.editor = false;
    const result = await updateDriveFileForMcp({
      ...base,
      contentBase64: Buffer.from("hi").toString("base64"),
    });
    expect(result.updated && result.editUrl).toBeFalsy();
  });

  it("answers politely and writes nothing while somebody has the file open", async () => {
    await takeLock(wopiFileRef("drive-1", "f1"), "lock-a");
    const result = await updateDriveFileForMcp({
      ...base,
      contentBase64: Buffer.from("hello").toString("base64"),
    });
    expect(result.updated).toBe(false);
    expect(h.calls.some((c) => c.url === "/v2/file/create")).toBe(false);
  });

  it("holds a lock while it writes and lets go afterwards", async () => {
    const ref = wopiFileRef("drive-1", "f1");
    const seen: (string | null)[] = [];
    h.onCreate = async () => {
      seen.push(await getLock(ref));
    };
    await updateDriveFileForMcp({
      ...base,
      contentBase64: Buffer.from("hello").toString("base64"),
    });
    expect(seen[0]).toMatch(/^mcp-update:/);
    expect(await getLock(ref)).toBeNull();
  });

  it("needs exactly one source", async () => {
    await expect(updateDriveFileForMcp({ ...base })).rejects.toThrow(
      /exactly one/i,
    );
    await expect(
      updateDriveFileForMcp({
        ...base,
        contentBase64: "aGk=",
        url: "https://files.example.test/a",
      }),
    ).rejects.toThrow(/exactly one/i);
  });

  describe("closing a link download", () => {
    const url = "https://files.example.com/plan.docx";
    function download() {
      const cancelled = vi.fn();
      fetchMock.mockResolvedValue(
        new Response(
          new ReadableStream<Uint8Array>({
            pull(c) {
              c.enqueue(new Uint8Array(5));
            },
            cancel: cancelled,
          }),
          { status: 200, headers: { "content-length": "10" } },
        ),
      );
      return cancelled;
    }

    it("closes it when the drive refuses the create call, and frees the lock", async () => {
      const cancelled = download();
      h.refuse = "/v2/file/create";
      await expect(updateDriveFileForMcp({ ...base, url })).rejects.toThrow();
      expect(cancelled).toHaveBeenCalled();
      expect(await getLock(wopiFileRef("drive-1", "f1"))).toBeNull();
    });

    it("closes it when the drive refuses a part, and frees the lock", async () => {
      const cancelled = download();
      h.refuse = "/v2/file/complete";
      await expect(updateDriveFileForMcp({ ...base, url })).rejects.toThrow();
      expect(cancelled).toHaveBeenCalled();
      expect(await getLock(wopiFileRef("drive-1", "f1"))).toBeNull();
    });
  });
});
