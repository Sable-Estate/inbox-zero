import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/prisma";
import { logAppConnected } from "@/utils/devices/app-connected-plugin";

vi.mock("@/utils/prisma");

const headers = new Headers({
  "x-forwarded-for": "203.0.113.8",
  "user-agent":
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Safari/605.1.15",
});

describe("logging a connected AI app", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(prisma.oauthClient.findFirst).mockResolvedValue({
      name: "Notes helper",
    } as never);
  });

  it("writes one row with the app name after the person accepts", async () => {
    await logAppConnected({
      userId: "user-1",
      body: { accept: true, oauth_query: "response_type=code&client_id=app-1" },
      failed: false,
      headers,
    });

    expect(prisma.signInLog.createMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({
          userId: "user-1",
          event: "APP_CONNECTED",
          appName: "Notes helper",
          ipAddress: "203.0.113.8",
        }),
      ],
    });
  });

  it("writes nothing when the person declines or the step failed", async () => {
    const oauth_query = "client_id=app-1";
    await logAppConnected({
      userId: "user-1",
      body: { accept: false, oauth_query },
      failed: false,
      headers,
    });
    await logAppConnected({
      userId: "user-1",
      body: { accept: true, oauth_query },
      failed: true,
      headers,
    });

    expect(prisma.signInLog.createMany).not.toHaveBeenCalled();
  });
});
