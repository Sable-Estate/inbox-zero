import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/utils/mcp/account-selection", () => ({
  resolveMcpEmailAccount: vi.fn(async () => ({
    id: "ea1",
    email: "sam@gashley.com",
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
import { assertDriveLinkActive } from "@/utils/mcp/drive-link";
import {
  createDriveFolderForMcp,
  deleteDriveItemForMcp,
  listDriveFilesForMcp,
  listDriveSpacesForMcp,
  moveDriveItemForMcp,
} from "@/utils/mcp/drive-folders";
import { readDriveFileForMcp } from "@/utils/mcp/drive-read";
import {
  listMyTeamsForMcp,
  resolveTeamSpaceConfig,
} from "@/utils/mcp/team-spaces";

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never;
const base = { userId: "u", logger };
const teamRow = {
  team: { name: "Finance", pdsDriveId: "1090", quotaBytes: BigInt(2) },
};

describe("team spaces", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(assertDriveLinkActive).mockResolvedValue(undefined);
    // A person on their own personal space: no shared key, admin AccessKey only.
    vi.stubEnv("PDS_DOMAIN_ID", "gfm");
    vi.stubEnv("PDS_API_KEY", "");
    vi.stubEnv("PDS_ACCESS_KEY_ID", "id");
    vi.stubEnv("PDS_ACCESS_KEY_SECRET", "secret");
    vi.stubEnv("PDS_API_KEY_OWNER_EMAILS", "");
    vi.mocked(prisma.user.findUnique).mockResolvedValue({
      pdsUserId: "pu1",
      ravenDriveEnabled: true,
    } as never);
    vi.mocked(prisma.orgTeamMember.findMany).mockResolvedValue([
      teamRow,
    ] as never);
  });

  it("lists nothing and makes no create calls before a drive is provisioned", async () => {
    vi.mocked(prisma.user.findUnique).mockResolvedValue({
      pdsUserId: null,
      _count: { emailAccounts: 1 },
      ravenDriveEnabled: true,
    } as never);
    const { calls, fetchFn } = drive();
    await expect(
      listDriveFilesForMcp({ ...base, fetchFn }),
    ).resolves.toMatchObject({
      items: [],
      message: "Raven Drive is being set up. Try again in a minute.",
    });
    await expect(
      listDriveSpacesForMcp({ ...base, fetchFn }),
    ).resolves.toMatchObject({
      spaces: [{ id: "1090", kind: "team" }],
    });
    expect(calls).toHaveLength(0);
  });

  it("an opted-out person gets empty lists and can opt in later", async () => {
    vi.mocked(prisma.user.findUnique).mockResolvedValue({
      pdsUserId: null,
      _count: { emailAccounts: 1 },
      ravenDriveEnabled: false,
    } as never);
    const { calls, fetchFn } = drive();
    await expect(
      listDriveFilesForMcp({ ...base, fetchFn }),
    ).resolves.toMatchObject({
      items: [],
      message: "Raven Drive can be added in settings.",
    });
    expect(calls).toHaveLength(0);
  });

  it("turning Raven Drive off hides an existing space and deletes nothing", async () => {
    vi.mocked(prisma.user.findUnique).mockResolvedValue({
      pdsUserId: "pu1",
      ravenDriveEnabled: false,
    } as never);
    const { calls, fetchFn } = drive();
    await expect(
      listDriveSpacesForMcp({ ...base, fetchFn }),
    ).resolves.toMatchObject({ spaces: [] });
    expect(
      calls.some(
        (call) => call.url.includes("delete") || call.url.includes("trash"),
      ),
    ).toBe(false);
    expect(prisma.user.update).not.toHaveBeenCalled();
  });

  it("refuses every drive tool once the person's drive link has ended", async () => {
    vi.mocked(assertDriveLinkActive).mockRejectedValue(
      new Error("Raven Drive is not available for this person."),
    );
    const { calls, fetchFn } = drive();
    await expect(listDriveFilesForMcp({ ...base, fetchFn })).rejects.toThrow(
      "not available",
    );
    await expect(
      listDriveFilesForMcp({ ...base, fetchFn, spaceId: "1090" }),
    ).rejects.toThrow("not available");
    await expect(listMyTeamsForMcp({ ...base })).rejects.toThrow(
      "not available",
    );
    expect(calls).toHaveLength(0);
  });

  it("refuses a space that is not one of the caller's teams", async () => {
    const { calls, fetchFn } = drive();
    await expect(
      listDriveFilesForMcp({ ...base, fetchFn, spaceId: "2001" }),
    ).rejects.toThrow("not one of your team spaces");
    await expect(
      readDriveFileForMcp({ ...base, fetchFn, spaceId: "2001", itemId: "f2" }),
    ).rejects.toThrow("not one of your team spaces");
    expect(calls.some((c) => c.url.includes("/v2/file/"))).toBe(false);
  });

  it("refuses every team space for a person on no team", async () => {
    vi.mocked(prisma.orgTeamMember.findMany).mockResolvedValue([]);
    const { calls, fetchFn } = drive();
    await expect(
      listDriveFilesForMcp({ ...base, fetchFn, spaceId: "1090" }),
    ).rejects.toThrow("not one of your team spaces");
    expect(calls.some((c) => c.url.includes("/v2/file/"))).toBe(false);
  });

  it("refuses a team space without the admin AccessKey", async () => {
    vi.stubEnv("PDS_API_KEY", "key");
    vi.stubEnv("PDS_ACCESS_KEY_ID", "");
    vi.stubEnv("PDS_ACCESS_KEY_SECRET", "");
    await expect(
      resolveTeamSpaceConfig({
        userId: "u",
        emailAccountId: "ea1",
        spaceId: "1090",
      }),
    ).rejects.toThrow("admin key is not set up");
  });

  it("lets a team member on a personal space into the team space", async () => {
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

  it("lists the own space and the team spaces from our own rows", async () => {
    const { calls, fetchFn } = drive();
    const result = await listDriveSpacesForMcp({ ...base, fetchFn });
    expect(result.spaces).toEqual([
      { id: "1050", name: "Your own Raven Drive space", kind: "own" },
      { id: "1090", name: "Finance team space", kind: "team", totalBytes: 2 },
    ]);
    expect(calls.some((c) => c.url.includes("list_my_group_drive"))).toBe(
      false,
    );
  });

  it("moves from the own space into a team space, checking both ends", async () => {
    const { calls, fetchFn } = drive();
    await moveDriveItemForMcp({
      ...base,
      fetchFn,
      itemId: "f2",
      toFolderId: "root",
      toSpaceId: "1090",
    });
    const move = calls.find((c) => c.url.endsWith("/v2/file/move"))!;
    expect(move.body).toMatchObject({
      drive_id: "1050",
      to_drive_id: "1090",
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

  it("list_my_teams only shows the caller's own memberships", async () => {
    vi.mocked(prisma.orgTeamMember.findMany).mockResolvedValue([
      {
        role: "LEAD",
        team: {
          id: "t1",
          name: "Finance",
          description: null,
          pdsDriveId: "1090",
          quotaBytes: BigInt(2),
          spaceStatus: "READY",
        },
      },
    ] as never);
    const result = await listMyTeamsForMcp({ ...base });
    expect(prisma.orgTeamMember.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { member: { emailAccountId: "ea1" } },
      }),
    );
    expect(result.teams).toEqual([
      {
        id: "t1",
        name: "Finance",
        description: undefined,
        role: "LEAD",
        space: { status: "READY", spaceId: "1090", totalBytes: 2 },
      },
    ]);
  });
});

function json(data: unknown) {
  return new Response(JSON.stringify(data), { status: 200 });
}

function drive() {
  const calls: { url: string; body: Record<string, unknown> }[] = [];
  const fetchFn = vi.fn(async (url: string, init: RequestInit) => {
    calls.push({ url, body: JSON.parse(String(init.body)) });
    if (url.endsWith("/v2/user/search"))
      return json({
        items: [{ user_id: "pu1", email: "sam@gashley.com", nick_name: "Sam" }],
      });
    if (url.endsWith("/v2/drive/list"))
      return json({ items: [{ drive_id: "1050" }] });
    if (url.endsWith("/v2/file/list")) return json({ items: [] });
    if (url.endsWith("/v2/file/create"))
      return json({ file_id: "new1", name: "2027" });
    return json({ file_id: "f2" });
  }) as unknown as typeof fetch;
  return { calls, fetchFn };
}
