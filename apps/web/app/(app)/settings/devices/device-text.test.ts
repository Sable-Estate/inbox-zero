import { setupI18n } from "@lingui/core";
import { describe, expect, it } from "vitest";
import {
  getDeviceLabel,
  getSignedInText,
} from "@/app/(app)/settings/devices/device-text";

const i18n = setupI18n({ locale: "en-GB", messages: { "en-GB": {} } });

describe("device words", () => {
  it("says browser and system, the apps, or another device", () => {
    expect(
      getDeviceLabel(i18n, {
        kind: "browser",
        browser: "Chrome",
        os: "Windows",
      }),
    ).toBe("Chrome on Windows");
    expect(getDeviceLabel(i18n, { kind: "iphone-app" })).toBe("iPhone app");
    expect(getDeviceLabel(i18n, { kind: "mac-app" })).toBe("Mac app");
    expect(getDeviceLabel(i18n, { kind: "unknown" })).toBe("Another device");
  });

  it("says the day, with the year only for an earlier year", () => {
    const now = new Date("2026-12-26T10:00:00Z");

    expect(getSignedInText(i18n, "2026-12-12T09:00:00Z", now)).toBe(
      "Signed in 12 December",
    );
    expect(getSignedInText(i18n, "2025-03-02T09:00:00Z", now)).toBe(
      "Signed in 2 March 2025",
    );
  });
});
