import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { EMAIL_ACCOUNT_HEADER } from "@/utils/config";
import { resolveDriveRouteScope } from "@/utils/mcp/drive-route-guard";
import { DRIVE_NOT_LINKED_MESSAGE } from "@/utils/mcp/drive-access";
import { getEmailAccount } from "@/utils/redis/account-validation";
import { getPersonalRavenDriveAvailability } from "@/utils/mcp/drive-folders";

vi.mock("@/utils/redis/account-validation", () => ({
  getEmailAccount: vi.fn(),
}));
vi.mock("@/utils/mcp/drive-folders", () => ({
  getPersonalRavenDriveAvailability: vi.fn(),
}));

describe("resolveDriveRouteScope", () => {
  beforeEach(() => {
    vi.mocked(getEmailAccount).mockResolvedValue("ana@example.com");
  });

  it("answers a person with no linked drive with the not-linked line", async () => {
    vi.mocked(getPersonalRavenDriveAvailability).mockResolvedValue({
      ready: false,
      reason: "not_linked",
    } as never);
    const scope = await resolveDriveRouteScope(
      new NextRequest("http://localhost/api/x", {
        headers: { [EMAIL_ACCOUNT_HEADER]: "acc-1" },
      }),
      "user-1",
    );
    expect(scope.response?.status).toBe(503);
    expect(await scope.response?.json()).toEqual({
      error: DRIVE_NOT_LINKED_MESSAGE,
    });
  });
});
