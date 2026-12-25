import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import { tryStoreDriveId } from "@/utils/mcp/drive-id-sweep";
import { checkDriveAccountMatch } from "@/utils/mcp/drive-link";

vi.mock("@/utils/prisma");
vi.mock("@/utils/mcp/drive-link", () => ({
  checkDriveAccountMatch: vi.fn(),
}));

const adminConfig = {
  domainId: "gfm",
  accessKeyId: "kid",
  accessKeySecret: "secret",
  parentFileId: "root",
  endpoint: "https://gfm.example.com",
  shareBaseUrl: "https://drive.example.com/s/",
};
const person = { id: "u1", emailAccounts: [{ email: "ana@x.com" }] };
const fetchFn = vi.fn(async () =>
  Response.json({ items: [{ user_id: "pu1", email: "ana@x.com" }] }),
) as unknown as typeof fetch;

beforeEach(() => vi.clearAllMocks());

describe("tryStoreDriveId", () => {
  it("lists an unverified address with the reason and stores nothing", async () => {
    vi.mocked(checkDriveAccountMatch).mockResolvedValue({
      ok: false,
      reason: "address not verified for this person",
    });
    const held = new Set<string | null>();
    const reason = await tryStoreDriveId({
      person,
      adminConfig,
      held,
      apply: true,
      fetchFn,
    });
    expect(reason).toBe("address not verified for this person");
    expect(prisma.user.update).not.toHaveBeenCalled();
    expect(held.size).toBe(0);
  });

  it("stores the drive id when the check passes, and only with --apply", async () => {
    vi.mocked(checkDriveAccountMatch).mockResolvedValue({ ok: true });
    expect(
      await tryStoreDriveId({
        person,
        adminConfig,
        held: new Set(),
        apply: false,
        fetchFn,
      }),
    ).toBeNull();
    expect(prisma.user.update).not.toHaveBeenCalled();

    await tryStoreDriveId({
      person,
      adminConfig,
      held: new Set(),
      apply: true,
      fetchFn,
    });
    expect(prisma.user.update).toHaveBeenCalledWith({
      where: { id: "u1" },
      data: { pdsUserId: "pu1" },
    });
  });
});
