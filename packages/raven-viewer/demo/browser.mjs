import { existsSync, readdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright-core";

const FIXED = [
  process.env.CHROMIUM_PATH,
  "/opt/pw-browsers/chromium",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
];
const CHROME_IN_DOWNLOAD = [
  "chrome-linux64/chrome",
  "chrome-linux/chrome",
  "chrome-mac/Chromium.app/Contents/MacOS/Chromium",
  "chrome-mac-arm64/Chromium.app/Contents/MacOS/Chromium",
  "chrome-win/chrome.exe",
];

/** Folders Playwright puts its browsers in, in the order it looks. */
function browserFolders() {
  return [
    process.env.PLAYWRIGHT_BROWSERS_PATH,
    "/opt/pw-browsers",
    path.join(os.homedir(), ".cache/ms-playwright"),
    path.join(os.homedir(), "Library/Caches/ms-playwright"),
    path.join(process.env.LOCALAPPDATA ?? "", "ms-playwright"),
  ].filter((folder) => folder && existsSync(folder));
}

export function findChromium() {
  for (const candidate of FIXED)
    if (candidate && existsSync(candidate)) return candidate;
  for (const folder of browserFolders())
    for (const name of readdirSync(folder).sort().reverse())
      if (name.startsWith("chromium-"))
        for (const executable of CHROME_IN_DOWNLOAD) {
          const full = path.join(folder, name, executable);
          if (existsSync(full)) return full;
        }
  // The browser the installed Playwright itself would start.
  const own = chromium.executablePath();
  return existsSync(own) ? own : undefined;
}

/** The one setting that lets the browser tests be skipped on a machine with no Chromium. */
export const ALLOW_NO_BROWSER = "RAVEN_VIEWER_ALLOW_NO_BROWSER";

export async function launchChromium() {
  const executablePath = findChromium();
  return chromium.launch({
    ...(executablePath && { executablePath }),
    args: ["--no-sandbox"],
    headless: true,
  });
}

/** Opens one frame of the demo host and records everything that goes wrong. */
export async function openFrame(
  browser,
  origin,
  { width, height = 844, theme = "light", ...params },
) {
  const context = await browser.newContext({
    viewport: { width, height },
    deviceScaleFactor: 1,
    colorScheme: theme,
  });
  const page = await context.newPage();
  const problems = { console: [], pageErrors: [], foreign: [] };
  page.on("console", (message) => {
    if (message.type() === "error") problems.console.push(message.text());
  });
  page.on("pageerror", (error) => problems.pageErrors.push(String(error)));
  page.on("request", (request) => {
    const url = request.url();
    if (
      url.startsWith("data:") ||
      url.startsWith("blob:") ||
      url.startsWith("about:")
    )
      return;
    if (!url.startsWith(origin)) problems.foreign.push(url);
  });
  const query = new URLSearchParams({ theme, ...params }).toString();
  await page.goto(`${origin}/demo/frame.html?${query}`);
  const frame = page.frameLocator("#view");
  return { page, frame, context, problems };
}

/** True when the viewer's page or the host's page scrolls sideways. */
export async function scrollsSideways(page) {
  const own = await page.evaluate(
    () =>
      document.documentElement.scrollWidth >
      document.documentElement.clientWidth,
  );
  const inner = await page
    .frames()
    .find((frame) => frame !== page.mainFrame())
    ?.evaluate(
      () =>
        document.documentElement.scrollWidth >
        document.documentElement.clientWidth,
    );
  return own || Boolean(inner);
}
