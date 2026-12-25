import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTestLogger } from "@/__tests__/helpers";
import { requestMailCheck } from "@/utils/mail-work/request";
import { catchUpAfterOutlookRateLimit } from "@/utils/outlook/rate-limit-catch-up";
import {
  markOutlookRateLimitCatchUp,
  takeOutlookRateLimitCatchUp,
} from "@/utils/redis/outlook-rate-limit-catch-up";

vi.mock("server-only", () => ({}));
vi.mock("@/utils/mail-work/request", () => ({ requestMailCheck: vi.fn() }));
vi.mock("@/utils/redis/outlook-rate-limit-catch-up", () => ({
  markOutlookRateLimitCatchUp: vi.fn(),
  takeOutlookRateLimitCatchUp: vi.fn(),
}));

const logger = createTestLogger();
const emailAccountId = "account-1";
const since = new Date("2026-10-01T10:00:00.000Z");

describe("catchUpAfterOutlookRateLimit", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it("does nothing when no notifications were skipped", async () => {
    vi.mocked(takeOutlookRateLimitCatchUp).mockResolvedValue(null);
    await catchUpAfterOutlookRateLimit({ emailAccountId, logger });
    expect(requestMailCheck).not.toHaveBeenCalled();
  });

  it("asks from just before the first skipped notification", async () => {
    vi.mocked(takeOutlookRateLimitCatchUp).mockResolvedValue(since);
    await catchUpAfterOutlookRateLimit({ emailAccountId, logger });
    expect(requestMailCheck).toHaveBeenCalledWith({
      emailAccountId,
      from: new Date("2026-10-01T09:55:00.000Z"),
    });
    expect(markOutlookRateLimitCatchUp).not.toHaveBeenCalled();
  });

  it("keeps the window when the request can't be saved", async () => {
    vi.mocked(takeOutlookRateLimitCatchUp).mockResolvedValue(since);
    vi.mocked(requestMailCheck).mockRejectedValue(new Error("db down"));
    await catchUpAfterOutlookRateLimit({ emailAccountId, logger });
    expect(markOutlookRateLimitCatchUp).toHaveBeenCalledWith(
      expect.objectContaining({ emailAccountId, since }),
    );
  });
});
