import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { redirectToSafeUrlMock } = vi.hoisted(() => ({
  redirectToSafeUrlMock: vi.fn(),
}));

vi.mock("@/utils/redirect", () => ({
  redirectToSafeUrl: redirectToSafeUrlMock,
}));

import { swrFetcher } from "@/providers/swr-fetcher";
import { BRAND_NAME } from "@/utils/branding";
import { SIGNED_OUT_ELSEWHERE_HEADER } from "@/utils/config";

describe("swrFetcher after a refused request", () => {
  beforeEach(() => {
    redirectToSafeUrlMock.mockReset();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("an open tab signed out elsewhere goes to /logout", async () => {
    vi.stubGlobal("window", {});
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json(
          { error: "Unauthorized", isKnownError: true },
          { status: 401, headers: { [SIGNED_OUT_ELSEWHERE_HEADER]: "1" } },
        ),
      ),
    );

    await swrFetcher("/api/user/devices");

    expect(redirectToSafeUrlMock).toHaveBeenCalledWith("/logout");
  });

  it("a session that ran out is not sent to /logout", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json(
          { error: "Unauthorized", isKnownError: true },
          { status: 401 },
        ),
      ),
    );

    await expect(swrFetcher("/api/user/devices")).rejects.toThrow();
    expect(redirectToSafeUrlMock).not.toHaveBeenCalled();
  });
});

describe("swrFetcher", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("replaces the browser's opaque network error with a readable one", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockRejectedValue(new TypeError("Failed to fetch")),
    );

    await expect(swrFetcher("/api/user/email-account")).rejects.toThrow(
      `Couldn't connect to ${BRAND_NAME}. Check your internet connection and try again.`,
    );
  });

  it("lets aborted requests through unchanged", async () => {
    const abort = new DOMException("The operation was aborted.", "AbortError");
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(abort));

    await expect(swrFetcher("/api/user/email-account")).rejects.toBe(abort);
  });
});
