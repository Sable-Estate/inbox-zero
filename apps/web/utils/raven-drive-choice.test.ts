import { describe, expect, it } from "vitest";
import {
  buildRavenDriveChoiceCookie,
  isRavenDriveChoiceOff,
} from "@/utils/raven-drive-choice";

describe("raven drive choice cookie", () => {
  it("a strange value means on", () => {
    expect(isRavenDriveChoiceOff("off")).toBe(true);
    for (const value of [
      "OFF",
      "false",
      "0",
      "on",
      "",
      " off",
      undefined,
      null,
    ])
      expect(isRavenDriveChoiceOff(value)).toBe(false);
  });

  it("off lives 15 minutes; on https it is SameSite=None; Secure so the cross-site POST of company sign-in and Apple carries it", () => {
    expect(buildRavenDriveChoiceCookie(false, { secure: true })).toBe(
      "raven_drive_choice=off; Path=/; SameSite=None; Secure; Max-Age=900",
    );
  });

  it("on http it stays Lax", () => {
    expect(buildRavenDriveChoiceCookie(false, { secure: false })).toBe(
      "raven_drive_choice=off; Path=/; SameSite=Lax; Max-Age=900",
    );
  });

  it("on removes an old cookie and sets nothing", () => {
    expect(buildRavenDriveChoiceCookie(true, { secure: false })).toBe(
      "raven_drive_choice=; Path=/; SameSite=Lax; Max-Age=0",
    );
    expect(buildRavenDriveChoiceCookie(true, { secure: true })).toBe(
      "raven_drive_choice=; Path=/; SameSite=None; Secure; Max-Age=0",
    );
  });
});
