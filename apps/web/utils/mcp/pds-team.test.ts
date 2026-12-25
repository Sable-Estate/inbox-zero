import { describe, expect, it, vi } from "vitest";
import { ensureTeamSpace } from "@/utils/mcp/pds-team";
import type { PdsConfig } from "@/utils/mcp/pds";

const adminConfig: PdsConfig = {
  domainId: "gfm",
  accessKeyId: "id",
  accessKeySecret: "secret",
  parentFileId: "root",
  endpoint: "https://gfm.api.aliyunpds.com",
  shareBaseUrl: "https://drive.example/s/",
};

describe("ensureTeamSpace", () => {
  it("refuses without the admin AccessKey and calls nothing", async () => {
    const { calls, fetchFn } = pds();
    await expect(
      ensureTeamSpace({
        config: { ...adminConfig, accessKeyId: undefined, apiKey: "k" },
        team: { name: "Finance" },
        quotaBytes: 5,
        fetchFn,
      }),
    ).rejects.toThrow("The Raven Drive admin key is not set up.");
    expect(calls).toHaveLength(0);
  });

  it("never creates a drive without an explicit size", async () => {
    const { calls, fetchFn } = pds();
    for (const quotaBytes of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(
        ensureTeamSpace({
          config: adminConfig,
          team: { name: "Finance" },
          quotaBytes,
          fetchFn,
        }),
      ).rejects.toThrow("explicit size limit");
    }
    expect(calls).toHaveLength(0);
  });

  it("makes no create call when the space already exists", async () => {
    const { calls, fetchFn } = pds();
    const result = await ensureTeamSpace({
      config: adminConfig,
      team: { name: "Finance", pdsGroupId: "g1", pdsDriveId: "d1" },
      quotaBytes: 5,
      fetchFn,
    });
    expect(result).toEqual({ groupId: "g1", driveId: "d1", created: false });
    expect(calls).toHaveLength(0);
  });

  it("reuses an existing group and only creates the drive", async () => {
    const { calls, fetchFn } = pds();
    await ensureTeamSpace({
      config: adminConfig,
      team: { name: "Finance", pdsGroupId: "g1" },
      quotaBytes: 5,
      fetchFn,
    });
    expect(calls.map((c) => c.url.split("/v2/")[1])).toEqual(["drive/create"]);
  });

  it("creates the group then a group-owned drive with an explicit size", async () => {
    const { calls, fetchFn } = pds();
    const onGroupCreated = vi.fn(async () => {});
    const result = await ensureTeamSpace({
      config: adminConfig,
      team: { name: "Finance" },
      quotaBytes: 53_687_091_200,
      onGroupCreated,
      fetchFn,
    });
    expect(result).toEqual({ groupId: "g1", driveId: "d1", created: true });
    expect(onGroupCreated).toHaveBeenCalledWith("g1");
    expect(calls[0].body).toMatchObject({ group_name: "Finance" });
    expect(calls[1].body).toMatchObject({
      owner: "g1",
      owner_type: "group",
      drive_type: "normal",
      total_size: 53_687_091_200,
    });
  });
});

function pds() {
  const calls: { url: string; body: Record<string, unknown> }[] = [];
  const fetchFn = vi.fn(async (url: string, init: RequestInit) => {
    calls.push({ url, body: JSON.parse(String(init.body)) });
    const body = url.endsWith("/v2/group/create")
      ? { group_id: "g1" }
      : { drive_id: "d1" };
    return new Response(JSON.stringify(body), { status: 200 });
  }) as unknown as typeof fetch;
  return { calls, fetchFn };
}
