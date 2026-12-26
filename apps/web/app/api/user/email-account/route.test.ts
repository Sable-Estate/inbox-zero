import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";

const settings = vi.hoisted(() => ({
  OPEN_TRACKING_DEFAULT_ON_USERS: "named@example.com" as string | undefined,
}));
vi.mock("@/env", () => ({ env: settings }));
vi.mock("@/utils/prisma");
vi.mock("@/utils/middleware", async () => {
  const { createWithEmailAccountTestMiddleware } = await vi.importActual<
    typeof import("@/__tests__/helpers")
  >("@/__tests__/helpers");

  return createWithEmailAccountTestMiddleware();
});
vi.mock("@/utils/email/rate-limit", () => ({
  getEmailProviderRateLimitState: vi.fn().mockResolvedValue(null),
}));

import { GET } from "./route";

describe("GET /api/user/email-account", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("the settings answer shows what applies", async () => {
    const cases = [
      { chosen: null, user: "named@example.com", shown: true },
      { chosen: null, user: "other@example.com", shown: false },
      { chosen: false, user: "named@example.com", shown: false },
      { chosen: true, user: "other@example.com", shown: true },
    ];

    for (const { chosen, user, shown } of cases) {
      prisma.emailAccount.findUnique.mockResolvedValue({
        id: "account-1",
        sentMessageOpenTrackingEnabled: chosen,
        user: { email: user },
      } as never);

      const response = await GET(
        new NextRequest("http://localhost:3000/api/user/email-account"),
        {} as never,
      );
      const body = await response.json();

      expect(body.sentMessageOpenTrackingEnabled).toBe(shown);
      expect(body.user).toBeUndefined();
    }
  });
});
