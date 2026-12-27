import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMemoryRedis } from "@/utils/__mocks__/memory-redis";
import { createScopedLogger } from "@/utils/logger";
import { wopiFileRef } from "@/utils/collabora/token";
import { getLock, takeLock } from "@/utils/collabora/lock";
import { updateDriveFileForMcp } from "./drive-update-file";

const h = vi.hoisted(() => ({
  memory: null as unknown,
  editor: true,
  calls: [] as { url: string; body?: Record<string, unknown> }[],
  onCreate: null as null | (() => Promise<void>),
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
        });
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
});
