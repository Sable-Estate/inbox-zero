import { describe, expect, it } from "vitest";
import { describeDevice } from "@/utils/devices/describe-device";

const CHROME_WINDOWS =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";
const EDGE_WINDOWS = `${CHROME_WINDOWS} Edg/130.0.0.0`;
const SAFARI_MAC =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.1 Safari/605.1.15";
const FIREFOX_LINUX =
  "Mozilla/5.0 (X11; Linux x86_64; rv:120.0) Gecko/20100101 Firefox/120.0";
const SAFARI_IPHONE =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.1 Mobile/15E148 Safari/604.1";
const CHROME_ANDROID =
  "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36";

describe("describeDevice", () => {
  it("names a browser and its system", () => {
    expect(describeDevice(CHROME_WINDOWS)).toEqual({
      kind: "browser",
      browser: "Chrome",
      os: "Windows",
    });
    expect(describeDevice(EDGE_WINDOWS)).toEqual({
      kind: "browser",
      browser: "Edge",
      os: "Windows",
    });
    expect(describeDevice(SAFARI_MAC)).toEqual({
      kind: "browser",
      browser: "Safari",
      os: "Mac",
    });
    expect(describeDevice(FIREFOX_LINUX)).toEqual({
      kind: "browser",
      browser: "Firefox",
      os: "Linux",
    });
    expect(describeDevice(SAFARI_IPHONE)).toEqual({
      kind: "browser",
      browser: "Safari",
      os: "iPhone",
    });
    expect(describeDevice(CHROME_ANDROID)).toEqual({
      kind: "browser",
      browser: "Chrome",
      os: "Android",
    });
  });

  it("names the phone app", () => {
    expect(describeDevice("InboxApp/1.2 CFNetwork/1494 Darwin/23.4.0")).toEqual(
      { kind: "iphone-app" },
    );
    expect(
      describeDevice("Expo/2.31 CFNetwork/1494.0.7 Darwin/23.4.0"),
    ).toEqual({ kind: "iphone-app" });
  });

  it("names the Mac app", () => {
    expect(
      describeDevice(
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) InboxZero/1.0.0 Chrome/130.0.0.0 Electron/33.0.0 Safari/537.36",
      ),
    ).toEqual({ kind: "mac-app" });
  });

  it("falls back to another device", () => {
    expect(describeDevice(null)).toEqual({ kind: "unknown" });
    expect(describeDevice("")).toEqual({ kind: "unknown" });
    expect(describeDevice("curl/8.0")).toEqual({ kind: "unknown" });
  });
});
