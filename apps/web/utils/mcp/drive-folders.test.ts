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
  getPersonalRavenDriveAvailability,
  listDriveFilesForMcp,
  listDriveSpacesForMcp,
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
    if (
      url.endsWith("/v2/drive/list") ||
      url.endsWith("/v2/drive/list_my_drives")
    )
      return json({ items: [{ drive_id: "mine", owner_type: "user" }] });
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

  it("reports the switch off before configuration or link availability", async () => {
    vi.mocked(prisma.user.findUnique).mockResolvedValue({
      pdsUserId: "u9",
      ravenDriveEnabled: false,
    } as never);
    vi.stubEnv("PDS_DOMAIN_ID", "");
    await expect(
      getPersonalRavenDriveAvailability({
        userId: "u",
        email: "made-up@example.invalid",
      }),
    ).resolves.toEqual({ ready: false, reason: "off" });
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

  it("finds an existing upload folder on a later provider page", async () => {
    const fetchFn = vi.fn(async (url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      if (url.endsWith("/v2/file/create"))
        return new Response(JSON.stringify({ code: "AlreadyExist" }), {
          status: 409,
        });
      if (url.endsWith("/v2/file/list")) {
        return json(
          body.marker === "m2"
            ? {
                items: [
                  { file_id: "existing-folder", name: "Taxes", type: "folder" },
                ],
              }
            : {
                items: Array.from({ length: 100 }, (_, index) => ({
                  file_id: `other-${index}`,
                  name: `Other ${index}`,
                  type: "folder",
                })),
                next_marker: "m2",
              },
        );
      }
      return json({ items: [{ drive_id: "mine", owner_type: "user" }] });
    }) as unknown as typeof fetch;

    await expect(
      createDriveFolderForMcp({
        ...base,
        fetchFn,
        name: "Taxes",
        reuseExisting: true,
      }),
    ).resolves.toMatchObject({ folder: { id: "existing-folder" } });
    expect(
      vi
        .mocked(fetchFn)
        .mock.calls.filter(([url]) => String(url).endsWith("/v2/file/list")),
    ).toHaveLength(2);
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
      _count: { emailAccounts: 1 },
      ravenDriveEnabled: true,
    } as never);
    const fetchFn = vi.fn(async () =>
      json({ items: [] }),
    ) as unknown as typeof fetch;
    await expect(
      listDriveFilesForMcp({ ...base, fetchFn }),
    ).resolves.toMatchObject({
      items: [],
      message: "Raven Drive is being set up. Try again in a minute.",
    });
    expect(fetchFn).not.toHaveBeenCalled();
  });
});

describe("drive availability", () => {
  beforeEach(() => {
    vi.mocked(prisma.user.findUnique).mockResolvedValue({
      pdsUserId: "u9",
      ravenDriveEnabled: true,
    } as never);
    vi.stubEnv("PDS_DOMAIN_ID", "gfm");
    vi.stubEnv("PDS_ACCESS_KEY_ID", "kid");
    vi.stubEnv("PDS_ACCESS_KEY_SECRET", "secret");
    vi.stubEnv("PDS_API_KEY", "");
    vi.stubEnv("PDS_API_KEY_OWNER_EMAILS", "kristen@gashley.com");
  });

  it("makes no drive calls for any entry when off", async () => {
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
    await expect(
      listRecycleBinForMcp({ ...base, fetchFn }),
    ).resolves.toMatchObject({
      items: [],
      message: "Raven Drive can be added in settings.",
    });
    await expect(
      listDriveSpacesForMcp({ ...base, fetchFn }),
    ).resolves.toMatchObject({
      spaces: [],
      message: "Raven Drive can be added in settings.",
    });
    const mutations = [
      createDriveFolderForMcp({ ...base, fetchFn, name: "New" }),
      renameDriveItemForMcp({ ...base, fetchFn, itemId: "f1", newName: "New" }),
      moveDriveItemForMcp({ ...base, fetchFn, itemId: "f1", toFolderId: "f2" }),
      deleteDriveItemForMcp({ ...base, fetchFn, itemId: "f1" }),
      restoreDriveItemForMcp({ ...base, fetchFn, itemId: "f1" }),
    ];
    for (const mutation of mutations)
      await expect(mutation).rejects.toThrow(
        "Raven Drive can be added in settings.",
      );
    expect(calls).toHaveLength(0);
  });

  it("lists and reads a team space while the personal space is setting up", async () => {
    vi.mocked(prisma.user.findUnique).mockResolvedValue({
      pdsUserId: null,
      _count: { emailAccounts: 1 },
      ravenDriveEnabled: true,
    } as never);
    vi.mocked(prisma.orgTeamMember.findMany).mockResolvedValue([
      { team: { name: "Sales", pdsDriveId: "team1", quotaBytes: BigInt(100) } },
    ] as never);
    const { calls, fetchFn } = drive();
    await expect(
      listDriveSpacesForMcp({ ...base, fetchFn }),
    ).resolves.toMatchObject({
      spaces: [{ id: "team1", kind: "team" }],
    });
    await listDriveFilesForMcp({ ...base, fetchFn, spaceId: "team1" });
    expect(
      calls.find((call) => call.url.endsWith("/v2/file/list"))?.body.drive_id,
    ).toBe("team1");
  });

  it("a person removed from a team loses every space operation at once", async () => {
    vi.mocked(prisma.orgTeamMember.findMany).mockResolvedValue([]);
    const { calls, fetchFn } = drive();
    const operations = [
      listDriveFilesForMcp({ ...base, fetchFn, spaceId: "team1" }),
      listRecycleBinForMcp({ ...base, fetchFn, spaceId: "team1" }),
      createDriveFolderForMcp({
        ...base,
        fetchFn,
        spaceId: "team1",
        name: "New",
      }),
      renameDriveItemForMcp({
        ...base,
        fetchFn,
        spaceId: "team1",
        itemId: "f1",
        newName: "New",
      }),
      moveDriveItemForMcp({
        ...base,
        fetchFn,
        spaceId: "team1",
        itemId: "f1",
        toFolderId: "f2",
      }),
      deleteDriveItemForMcp({
        ...base,
        fetchFn,
        spaceId: "team1",
        itemId: "f1",
      }),
      restoreDriveItemForMcp({
        ...base,
        fetchFn,
        spaceId: "team1",
        itemId: "f1",
      }),
    ];
    for (const operation of operations)
      await expect(operation).rejects.toThrow("not one of your team spaces");
    expect(
      calls.filter((call) => !call.url.endsWith("/v2/drive/list")),
    ).toHaveLength(0);
  });

  it("uses the shared key with an empty personal account id", async () => {
    vi.stubEnv("PDS_API_KEY", "shared");
    vi.mocked(prisma.user.findUnique).mockResolvedValue({
      pdsUserId: null,
      _count: { emailAccounts: 1 },
      ravenDriveEnabled: true,
    } as never);
    vi.mocked(prisma.orgTeamMember.findMany).mockResolvedValue([]);
    const { calls, fetchFn } = drive();
    await listDriveSpacesForMcp({ ...base, fetchFn });
    expect(calls.some((call) => call.url.endsWith("/v2/user/create"))).toBe(
      false,
    );
    expect(calls.some((call) => call.url.endsWith("/v2/file/list"))).toBe(
      false,
    );
  });
});

describe("moving, trashing and restoring truthfully (outcome 4)", () => {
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

  function driveWith(handlers: Record<string, () => Response>) {
    const calls: Call[] = [];
    const fetchFn = vi.fn(async (url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      calls.push({ url, body });
      for (const [suffix, handler] of Object.entries(handlers))
        if (url.endsWith(suffix)) return handler();
      return drive().fetchFn(url, init);
    }) as unknown as typeof fetch;
    return { calls, fetchFn };
  }

  it("a name clash on move answers 'not moved', and the item stays", async () => {
    const { fetchFn } = driveWith({
      "/v2/file/move": () =>
        new Response(JSON.stringify({ code: "AlreadyExist" }), {
          status: 409,
        }),
    });
    const result = await moveDriveItemForMcp({
      ...base,
      fetchFn,
      itemId: "f2",
      toFolderId: "f1",
    });
    expect(result.item).toMatchObject({ id: "f2", moved: false });
    expect(result.note).toMatch(/already exists/i);
  });

  it("a move that finishes later is followed, and answered as moved", async () => {
    let polls = 0;
    const { fetchFn } = driveWith({
      "/v2/file/move": () => json({ file_id: "f2", async_task_id: "task-1" }),
      "/v2/task/get_async_task": () => {
        polls++;
        return json({ status: polls < 2 ? "Running" : "Succeed" });
      },
    });
    const result = await moveDriveItemForMcp({
      ...base,
      fetchFn,
      itemId: "f2",
      toFolderId: "f1",
      sleepFn: async () => undefined,
    });
    expect(result.item).toMatchObject({ id: "f2", moved: true, movedTo: "f1" });
    expect(polls).toBeGreaterThan(1);
  });

  it("a move still running past 30s answers 'still moving' with a taskId to check again", async () => {
    const { fetchFn } = driveWith({
      "/v2/file/move": () => json({ file_id: "f2", async_task_id: "task-1" }),
      "/v2/task/get_async_task": () => json({ status: "Running" }),
    });
    const result = await moveDriveItemForMcp({
      ...base,
      fetchFn,
      itemId: "f2",
      toFolderId: "f1",
      sleepFn: async () => undefined,
    });
    expect(result.item).toMatchObject({
      id: "f2",
      moved: false,
      taskId: "task-1",
    });
    expect(result.note).toMatch(/still moving/i);
  });

  it("resuming a move with taskId polls the task instead of moving again", async () => {
    const { calls, fetchFn } = driveWith({
      "/v2/task/get_async_task": () => json({ status: "Succeed" }),
    });
    const result = await moveDriveItemForMcp({
      ...base,
      fetchFn,
      itemId: "f2",
      toFolderId: "f1",
      taskId: "task-1",
      sleepFn: async () => undefined,
    });
    expect(result.item).toMatchObject({ id: "f2", moved: true });
    expect(calls.some((c) => c.url.endsWith("/v2/file/move"))).toBe(false);
  });

  it("a move the drive fails to finish is reported as not moved", async () => {
    const { fetchFn } = driveWith({
      "/v2/file/move": () => json({ file_id: "f2", async_task_id: "task-1" }),
      "/v2/task/get_async_task": () => json({ status: "Failed" }),
    });
    const result = await moveDriveItemForMcp({
      ...base,
      fetchFn,
      itemId: "f2",
      toFolderId: "f1",
      sleepFn: async () => undefined,
    });
    expect(result.item).toMatchObject({ id: "f2", moved: false });
    expect(result.note).toMatch(/could not finish/i);
  });

  it("a trash that finishes later is followed, same as a move", async () => {
    let polls = 0;
    const { fetchFn } = driveWith({
      "/v2/recyclebin/trash": () => json({ async_task_id: "task-2" }),
      "/v2/task/get_async_task": () => {
        polls++;
        return json({ status: polls < 2 ? "Running" : "Succeed" });
      },
    });
    const result = await deleteDriveItemForMcp({
      ...base,
      fetchFn,
      itemId: "f2",
      sleepFn: async () => undefined,
    });
    expect(result.completed).toBe(true);
    expect(result.item.status).toBe("in recycle bin");
  });

  it("a restore still running past 30s answers with a taskId to check again", async () => {
    const { fetchFn } = driveWith({
      "/v2/recyclebin/restore": () => json({ async_task_id: "task-3" }),
      "/v2/task/get_async_task": () => json({ status: "Running" }),
    });
    const result = await restoreDriveItemForMcp({
      ...base,
      fetchFn,
      itemId: "f9",
      sleepFn: async () => undefined,
    });
    expect(result.completed).toBe(false);
    expect(result.item).toMatchObject({ id: "f9", taskId: "task-3" });
    expect(result.note).toMatch(/restore_drive_item again/i);
  });
});
