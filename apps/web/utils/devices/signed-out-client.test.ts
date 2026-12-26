import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { redirectMock } = vi.hoisted(() => ({ redirectMock: vi.fn() }));
vi.mock("@/utils/redirect", () => ({ redirectToSafeUrl: redirectMock }));

import { SIGNED_OUT_ELSEWHERE_HEADER } from "@/utils/config";
import { handleSignedOutElsewhere } from "@/utils/devices/signed-out-client";

const refused = () =>
  new Response("{}", {
    status: 401,
    headers: { [SIGNED_OUT_ELSEWHERE_HEADER]: "1" },
  });

describe("handleSignedOutElsewhere", () => {
  beforeEach(() => redirectMock.mockReset());
  afterEach(() => vi.unstubAllGlobals());

  it("signed out elsewhere goes to /logout", () => {
    vi.stubGlobal("window", {});

    expect(handleSignedOutElsewhere(refused())).toBe(true);
    expect(redirectMock).toHaveBeenCalledWith("/logout");
  });

  it("ran out goes nowhere here: a 401 without the header is left to /login", () => {
    vi.stubGlobal("window", {});

    expect(handleSignedOutElsewhere(new Response("{}", { status: 401 }))).toBe(
      false,
    );
    expect(redirectMock).not.toHaveBeenCalled();
  });

  it("in the mail engine's worker it does not throw and leaves the marker cookie to decide", () => {
    expect(handleSignedOutElsewhere(refused())).toBe(false);
    expect(redirectMock).not.toHaveBeenCalled();
  });
});
