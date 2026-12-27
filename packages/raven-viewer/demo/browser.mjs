import { existsSync } from "node:fs";
import { chromium } from "playwright-core";

const CANDIDATES = [process.env.CHROMIUM_PATH, "/opt/pw-browsers/chromium"];

export function findChromium() {
  return CANDIDATES.find((candidate) => candidate && existsSync(candidate));
}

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
