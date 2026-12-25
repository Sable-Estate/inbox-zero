import { describe, expect, it, vi, beforeEach } from "vitest";

vi.mock("@/utils/mcp/account-selection", () => ({
  resolveMcpEmailAccount: vi.fn(async () => ({
    id: "ea1",
    email: "kristen@gashley.com",
    provider: "microsoft",
  })),
}));
vi.mock("@/utils/mcp/email-tools", () => ({ mcpAccountSelectorShape: {} }));
vi.mock("@/utils/prisma");
vi.mock("@/utils/mcp/drive-link", () => ({
  assertDriveLinkActive: vi.fn(async () => undefined),
  checkDriveAccountMatch: vi.fn(async () => ({ ok: true })),
}));

import prisma from "@/utils/prisma";
import {
  createDriveFolderForMcp,
  deleteDriveItemForMcp,
  listDriveFilesForMcp,
  listRecycleBinForMcp,
  moveDriveItemForMcp,
  renameDriveItemForMcp,
  restoreDriveItemForMcp,
} from "@/utils/mcp/drive-folders";

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never;

function json(data: unknown) {
  return new Response(JSON.stringify(data), { status: 200 });
}

type Call = { url: string; body: Record<string, unknown> };

function drive() {
  const calls: Call[] = [];
  const fetchFn = vi.fn(async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    calls.push({ url, body });
    if (url.endsWith("/v2/user/search"))
      return json({
        items: [{ user_id: "u9", email: "kristen@gashley.com" }],
      });
    if (url.endsWith("/v2/drive/list"))
      return json({ items: [{ drive_id: "mine" }] });
    if (url.endsWith("/v2/file/list"))
      return json({
        items: [
          { file_id: "f1", name: "Invoices", type: "folder" },
          { file_id: "f2", name: "a.pdf", type: "file", size: 3 },
        ],
        next_marker: "m2",
      });
    if (url.endsWith("/v2/file/create"))
      return json({ file_id: "new1", name: "Taxes" });
    if (url.endsWith("/v2/file/update")) return json({ name: "Renamed" });
    if (url.endsWith("/v2/recyclebin/list"))
      return json({
        items: [{ file_id: "f9", name: "old.pdf", type: "file" }],
      });
    return json({ file_id: "f2" });
  }) as unknown as typeof fetch;
  return { calls, fetchFn };
}

const base = { userId: "u", logger };

describe("own-space drive folders", () => {
  beforeEach(() => {
    vi.mocked(prisma.user.findUnique).mockResolvedValue({
      pdsUserId: "u9",
      ravenDriveEnabled: true,
    } as never);
    vi.stubEnv("PDS_DOMAIN_ID", "gfm");
    vi.stubEnv("PDS_ACCESS_KEY_ID", "kid");
    vi.stubEnv("PDS_ACCESS_KEY_SECRET", "secret");
    vi.stubEnv("PDS_API_KEY", "");
    vi.stubEnv("PDS_API_KEY_OWNER_EMAILS", "sam@gashley.com");
  });

  it("lists only the caller's own drive", async () => {
    const { calls, fetchFn } = drive();
    const result = await listDriveFilesForMcp({ ...base, fetchFn });
    expect(result.items.map((i) => i.kind)).toEqual(["folder", "file"]);
    expect(result.nextMarker).toBe("m2");
    const list = calls.find((c) => c.url.endsWith("/v2/file/list"))!;
    expect(list.body).toMatchObject({
      drive_id: "mine",
      parent_file_id: "root",
    });
  });

  it("creates folders, renames and moves inside that same drive", async () => {
    const { calls, fetchFn } = drive();
    const made = await createDriveFolderForMcp({
      ...base,
      fetchFn,
      name: "Taxes",
      parentFolderId: "f1",
    });
    expect(made.folder.id).toBe("new1");
    await renameDriveItemForMcp({
      ...base,
      fetchFn,
      itemId: "f2",
      newName: "Renamed",
    });
    await moveDriveItemForMcp({
      ...base,
      fetchFn,
      itemId: "f2",
      toFolderId: "f1",
    });
    const fileCalls = calls.filter((c) => c.url.includes("/v2/file/"));
    for (const call of fileCalls) expect(call.body.drive_id).toBe("mine");
    const move = calls.find((c) => c.url.endsWith("/v2/file/move"))!;
    expect(move.body).toMatchObject({
      to_drive_id: "mine",
      to_parent_file_id: "f1",
    });
  });

  it("delete only moves to the recycle bin, inside the caller's own drive", async () => {
    const { calls, fetchFn } = drive();
    const result = await deleteDriveItemForMcp({
      ...base,
      fetchFn,
      itemId: "f2",
    });
    expect(result.item.status).toBe("in recycle bin");
    const trash = calls.find((c) => c.url.endsWith("/v2/recyclebin/trash"))!;
    expect(trash.body).toMatchObject({ drive_id: "mine", file_id: "f2" });
    expect(calls.some((c) => /delete/.test(c.url))).toBe(false);
    await expect(
      deleteDriveItemForMcp({ ...base, fetchFn, itemId: "root" }),
    ).rejects.toThrow("top of your drive");
  });

  it("lists the recycle bin and restores inside the caller's own drive", async () => {
    const { calls, fetchFn } = drive();
    const bin = await listRecycleBinForMcp({ ...base, fetchFn });
    expect(bin.items[0]).toMatchObject({ id: "f9", name: "old.pdf" });
    const restored = await restoreDriveItemForMcp({
      ...base,
      fetchFn,
      itemId: "f9",
    });
    expect(restored.item.status).toBe("restored");
    const restore = calls.find((c) =>
      c.url.endsWith("/v2/recyclebin/restore"),
    )!;
    expect(restore.body).toMatchObject({ drive_id: "mine", file_id: "f9" });
    await expect(
      restoreDriveItemForMcp({ ...base, fetchFn, itemId: "root" }),
    ).rejects.toThrow("top of your drive");
  });

  it("refuses to rename or move the top of the space", async () => {
    const { fetchFn } = drive();
    await expect(
      renameDriveItemForMcp({ ...base, fetchFn, itemId: "root", newName: "x" }),
    ).rejects.toThrow("top of your drive");
    await expect(
      moveDriveItemForMcp({
        ...base,
        fetchFn,
        itemId: "root",
        toFolderId: "f1",
      }),
    ).rejects.toThrow("top of your drive");
  });

  it("returns an empty setting-up list when the person has no drive account", async () => {
    vi.mocked(prisma.user.findUnique).mockResolvedValue({
      pdsUserId: null,
      ravenDriveEnabled: true,
    } as never);
    const fetchFn = vi.fn(async () =>
      json({ items: [] }),
    ) as unknown as typeof fetch;
    await expect(
      listDriveFilesForMcp({ ...base, fetchFn }),
    ).resolves.toMatchObject({
      items: [],
      message: "Raven Drive is being set up.",
    });
    expect(fetchFn).not.toHaveBeenCalled();
  });
});
