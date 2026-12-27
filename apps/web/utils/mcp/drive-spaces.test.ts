import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/utils/mcp/account-selection", () => ({
  resolveMcpEmailAccount: vi.fn(async () => ({
    id: "ea1",
    email: "sam@gashley.com",
    provider: "microsoft",
  })),
}));
vi.mock("@/utils/mcp/email-tools", () => ({ mcpAccountSelectorShape: {} }));

import {
  canUseTeamSpaces,
  createDriveFolderForMcp,
  deleteDriveItemForMcp,
  listDriveFilesForMcp,
  listDriveSpacesForMcp,
  moveDriveItemForMcp,
} from "@/utils/mcp/drive-folders";
import { readDriveFileForMcp } from "@/utils/mcp/drive-read";

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never;
const base = { userId: "u", logger };

describe("team spaces", () => {
  beforeEach(() => {
    vi.stubEnv("PDS_DOMAIN_ID", "gfm");
    vi.stubEnv("PDS_API_KEY", "key");
    vi.stubEnv("PDS_ACCESS_KEY_ID", "");
    vi.stubEnv("PDS_ACCESS_KEY_SECRET", "");
    vi.stubEnv("PDS_API_KEY_OWNER_EMAILS", "sam@gashley.com");
    vi.stubEnv("PDS_TEAM_SPACE_EMAILS", "sam@gashley.com");
  });

  it("is off unless the mailbox is in both lists", () => {
    const env = {
      PDS_API_KEY_OWNER_EMAILS: "sam@gashley.com",
      PDS_TEAM_SPACE_EMAILS: "",
    };
    expect(canUseTeamSpaces("sam@gashley.com", env)).toBe(false);
    expect(
      canUseTeamSpaces("other@gashley.com", {
        PDS_API_KEY_OWNER_EMAILS: "sam@gashley.com",
        PDS_TEAM_SPACE_EMAILS: "other@gashley.com",
      }),
    ).toBe(false);
    expect(
      canUseTeamSpaces("Sam@Gashley.com", {
        PDS_API_KEY_OWNER_EMAILS: "sam@gashley.com",
        PDS_TEAM_SPACE_EMAILS: " sam@gashley.com ",
      }),
    ).toBe(true);
  });

  it("lists the own space, the enterprise space and team spaces", async () => {
    const { fetchFn } = drive();
    const result = await listDriveSpacesForMcp({ ...base, fetchFn });
    expect(result.spaces).toEqual([
      { id: "1050", name: "Your own drive space", kind: "own" },
      {
        id: "1000",
        name: "GFM",
        kind: "enterprise",
        usedBytes: 5,
        totalBytes: 10,
      },
      {
        id: "1090",
        name: "GFM Finance",
        kind: "team",
        usedBytes: 1,
        totalBytes: 2,
      },
    ]);
    expect(result.note).toBeUndefined();
  });

  it("lists only the own space when team spaces are off", async () => {
    vi.stubEnv("PDS_TEAM_SPACE_EMAILS", "");
    const { calls, fetchFn } = drive();
    const result = await listDriveSpacesForMcp({ ...base, fetchFn });
    expect(result.spaces.map((s) => s.kind)).toEqual(["own"]);
    expect(result.note).toMatch("not turned on");
    expect(calls.some((c) => c.url.includes("list_my_group_drive"))).toBe(
      false,
    );
  });

  it("works inside a team space the drive lists", async () => {
    const { calls, fetchFn } = drive();
    await listDriveFilesForMcp({ ...base, fetchFn, spaceId: "1090" });
    await createDriveFolderForMcp({
      ...base,
      fetchFn,
      spaceId: "1090",
      name: "2027",
    });
    await deleteDriveItemForMcp({
      ...base,
      fetchFn,
      spaceId: "1090",
      itemId: "f2",
    });
    const work = calls.filter(
      (c) => c.url.includes("/v2/file/") || c.url.includes("/v2/recyclebin/"),
    );
    expect(work).toHaveLength(3);
    for (const call of work) expect(call.body.drive_id).toBe("1090");
  });

  it("refuses a space the drive does not list", async () => {
    const { calls, fetchFn } = drive();
    await expect(
      listDriveFilesForMcp({ ...base, fetchFn, spaceId: "2001" }),
    ).rejects.toThrow("not one of your team spaces");
    await expect(
      readDriveFileForMcp({ ...base, fetchFn, spaceId: "2001", itemId: "f2" }),
    ).rejects.toThrow("not one of your team spaces");
    expect(calls.some((c) => c.url.includes("/v2/file/"))).toBe(false);
  });

  it("refuses team spaces when they are off for the mailbox", async () => {
    vi.stubEnv("PDS_TEAM_SPACE_EMAILS", "");
    const { calls, fetchFn } = drive();
    await expect(
      listDriveFilesForMcp({ ...base, fetchFn, spaceId: "1090" }),
    ).rejects.toThrow("not turned on");
    expect(calls.some((c) => c.url.includes("/v2/file/"))).toBe(false);
  });

  it("moves from the own space into a team space, checking both ends", async () => {
    const { calls, fetchFn } = drive();
    const result = await moveDriveItemForMcp({
      ...base,
      fetchFn,
      itemId: "f2",
      toFolderId: "root",
      toSpaceId: "1090",
    });
    expect(result.item.spaceId).toBe("1090");
    const move = calls.find((c) => c.url.endsWith("/v2/file/move"))!;
    expect(move.body).toMatchObject({
      drive_id: "1050",
      file_id: "f2",
      to_drive_id: "1090",
      to_parent_file_id: "root",
    });
    await expect(
      moveDriveItemForMcp({
        ...base,
        fetchFn,
        itemId: "f2",
        toFolderId: "root",
        toSpaceId: "2001",
      }),
    ).rejects.toThrow("not one of your team spaces");
  });
});

function json(data: unknown) {
  return new Response(JSON.stringify(data), { status: 200 });
}

function drive() {
  const calls: { url: string; body: Record<string, unknown> }[] = [];
  const fetchFn = vi.fn(async (url: string, init: RequestInit) => {
    calls.push({ url, body: JSON.parse(String(init.body)) });
    if (url.endsWith("/v2/drive/list_my_drives"))
      return json({ items: [{ drive_id: "1050", drive_type: "normal" }] });
    if (url.endsWith("/v2/drive/list_my_group_drive"))
      return json({
        root_group_drive: {
          drive_id: "1000",
          drive_name: "GFM",
          used_size: 5,
          total_size: 10,
        },
        items: [
          {
            drive_id: "1090",
            drive_name: "GFM Finance",
            used_size: 1,
            total_size: 2,
          },
        ],
      });
    if (url.endsWith("/v2/file/list")) return json({ items: [] });
    if (url.endsWith("/v2/file/create"))
      return json({ file_id: "new1", name: "2027" });
    return json({ file_id: "f2" });
  }) as unknown as typeof fetch;
  return { calls, fetchFn };
}
