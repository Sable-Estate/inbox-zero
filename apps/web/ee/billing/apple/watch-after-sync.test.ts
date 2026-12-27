import { describe, expect, it, vi } from "vitest";
import { createTestLogger } from "@/__tests__/helpers";
import prisma from "@/utils/__mocks__/prisma";
import { trackServerConversionEvent } from "@/utils/analytics/server-conversion-events";
import { ensureEmailAccountsWatched } from "@/utils/email/watch-manager";
import { syncAppleSubscriptionToDb } from "./index";

vi.mock("@/env", () => ({
  env: {
    APPLE_IAP_BUNDLE_ID: "com.example.app",
    APPLE_IAP_LOCAL_TESTING: true,
    NODE_ENV: "test",
  },
}));
vi.mock("next/server", () => ({ after: vi.fn((run) => run) }));
vi.mock("@/utils/prisma");
vi.mock("@/utils/email/watch-manager", () => ({
  ensureEmailAccountsWatched: vi.fn(),
}));
vi.mock("@/utils/analytics/server-conversion-events", () => ({
  trackServerConversionEvent: vi.fn(),
}));

describe("syncAppleSubscriptionToDb", () => {
  it("tracks the conversion without waiting for the watch, which keeps its own follow-up open", async () => {
    prisma.premium.findFirst.mockResolvedValue(null);
    prisma.user.findUnique.mockResolvedValue({
      premiumId: "premium-1",
    } as never);
    prisma.premium.findUnique.mockResolvedValue(null);
    prisma.premium.update.mockImplementation((async ({ data }: any) => ({
      id: "premium-1",
      users: [{ id: "user-1" }],
      ...data,
    })) as never);

    let finishWatch = () => {};
    vi.mocked(ensureEmailAccountsWatched).mockReturnValue(
      new Promise((resolve) => {
        finishWatch = () => resolve([]);
      }),
    );

    const { after } = await import("next/server");
    await syncAppleSubscriptionToDb({
      authenticatedUserId: "user-1",
      logger: createTestLogger(),
      verifiedTransaction: {
        expiresDate: Date.now() + 7 * 24 * 60 * 60 * 1000,
        originalTransactionId: "orig-1",
        productId: "com.getinboxzero.starter.monthly.v2",
        purchaseDate: Date.now(),
        transactionId: "txn-1",
      } as never,
    });

    const followUps = vi
      .mocked(after)
      .mock.calls.map((call) => call[0] as () => Promise<void>);
    expect(followUps).toHaveLength(2);

    // The conversion event is tracked while the watch is still at work.
    const [watch, tracking] = followUps;
    let watchDone = false;
    const watching = watch().then(() => {
      watchDone = true;
    });
    await tracking();
    expect(ensureEmailAccountsWatched).toHaveBeenCalled();
    expect(trackServerConversionEvent).toHaveBeenCalled();
    expect(watchDone).toBe(false);

    finishWatch();
    await watching;
    expect(watchDone).toBe(true);
  });
});
