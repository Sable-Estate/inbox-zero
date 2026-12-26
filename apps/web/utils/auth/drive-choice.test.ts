import { describe, expect, it, vi } from "vitest";
import {
  clearRavenDriveChoice,
  takeRavenDriveChoice,
} from "@/utils/auth/drive-choice";

function ctxWith(cookie: string | undefined) {
  return {
    getCookie: vi.fn(() => cookie),
    setCookie: vi.fn(),
  } as any;
}

describe("takeRavenDriveChoice", () => {
  it("off turns the drive off and leaves the cookie for a retry", () => {
    const ctx = ctxWith("off");
    expect(takeRavenDriveChoice(ctx)).toEqual({ ravenDriveEnabled: false });
    expect(ctx.setCookie).not.toHaveBeenCalled();
  });

  it("a strange value means on", () => {
    expect(takeRavenDriveChoice(ctxWith("banana"))).toBeNull();
    expect(takeRavenDriveChoice(ctxWith(undefined))).toBeNull();
  });

  it("works without a request context", () => {
    expect(takeRavenDriveChoice(null)).toBeNull();
  });
});

describe("clearRavenDriveChoice", () => {
  it("the cookie is gone after use, also a strange one", () => {
    for (const value of ["off", "banana"]) {
      const ctx = ctxWith(value);
      clearRavenDriveChoice(ctx);
      expect(ctx.setCookie).toHaveBeenCalledWith("raven_drive_choice", "", {
        maxAge: 0,
        path: "/",
      });
    }
  });

  it("on https the removal carries SameSite=None; Secure like the cookie", () => {
    const ctx = {
      ...ctxWith("off"),
      context: { baseURL: "https://app.example.invalid/api/auth" },
    };
    clearRavenDriveChoice(ctx);
    expect(ctx.setCookie).toHaveBeenCalledWith("raven_drive_choice", "", {
      maxAge: 0,
      path: "/",
      sameSite: "none",
      secure: true,
    });
  });

  it("sets nothing when there is no cookie", () => {
    const ctx = ctxWith(undefined);
    clearRavenDriveChoice(ctx);
    clearRavenDriveChoice(null);
    expect(ctx.setCookie).not.toHaveBeenCalled();
  });
});
