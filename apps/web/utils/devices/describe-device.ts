export type DeviceDescription =
  | { kind: "browser"; browser: string; os: string }
  | { kind: "iphone-app" }
  | { kind: "mac-app" }
  | { kind: "unknown" };

// Order matters: Edge and Opera also say Chrome, Chrome also says Safari.
const BROWSERS: [RegExp, string][] = [
  [/Edg(e|A|iOS)?\//, "Edge"],
  [/OPR\/|Opera/, "Opera"],
  [/Firefox\/|FxiOS\//, "Firefox"],
  [/Chrome\/|CriOS\//, "Chrome"],
  [/Safari\//, "Safari"],
];

// iPhone and Android come before Mac and Linux: their strings mention both.
const SYSTEMS: [RegExp, string][] = [
  [/iPad/, "iPad"],
  [/iPhone|iPod/, "iPhone"],
  [/Android/, "Android"],
  [/Windows/, "Windows"],
  [/Macintosh|Mac OS X/, "Mac"],
  [/CrOS/, "Chromebook"],
  [/Linux|X11/, "Linux"],
];

export function describeDevice(
  userAgent: string | null | undefined,
): DeviceDescription {
  if (!userAgent) return { kind: "unknown" };

  if (/Electron\//.test(userAgent) && /Macintosh|Mac OS X/.test(userAgent)) {
    return { kind: "mac-app" };
  }
  if (/CFNetwork/.test(userAgent) && /Darwin/.test(userAgent)) {
    return { kind: "iphone-app" };
  }

  const browser = BROWSERS.find(([pattern]) => pattern.test(userAgent))?.[1];
  const os = SYSTEMS.find(([pattern]) => pattern.test(userAgent))?.[1];
  if (!browser || !os) return { kind: "unknown" };

  return { kind: "browser", browser, os };
}
