import { describe, expect, it, vi } from "vitest";
import { takeRavenDriveChoice } from "@/utils/auth/drive-choice";

function ctxWith(cookie: string | undefined) {
  return {
    getCookie: vi.fn(() => cookie),
    setCookie: vi.fn(),
  } as any;
}

describe("takeRavenDriveChoice", () => {
  it("off turns the drive off and the cookie is gone after use", () => {
    const ctx = ctxWith("off");
    expect(takeRavenDriveChoice(ctx)).toEqual({ ravenDriveEnabled: false });
    expect(ctx.setCookie).toHaveBeenCalledWith("raven_drive_choice", "", {
      maxAge: 0,
      path: "/",
    });
  });

  it("a strange value means on, and is removed", () => {
    const ctx = ctxWith("banana");
    expect(takeRavenDriveChoice(ctx)).toBeNull();
    expect(ctx.setCookie).toHaveBeenCalled();
  });

  it("no cookie means on and sets nothing", () => {
    const ctx = ctxWith(undefined);
    expect(takeRavenDriveChoice(ctx)).toBeNull();
    expect(ctx.setCookie).not.toHaveBeenCalled();
  });

  it("works without a request context", () => {
    expect(takeRavenDriveChoice(null)).toBeNull();
  });
});
