import { mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { launchChromium, openFrame, scrollsSideways } from "./browser.mjs";
import { startDemo } from "./serve.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const out = path.join(here, "../shots");
const PLACES = ["today", "emails", "files", "messages", "projects"];
const WIDTHS = [320, 390, 1280];

await mkdir(out, { recursive: true });
const { server, origin } = await startDemo();
const browser = await launchChromium();
let failures = 0;

async function capture({ place, mode, width, theme, item, account }, name) {
  const height = width >= 720 ? 800 : 844;
  const { page, frame, context, problems } = await openFrame(browser, origin, {
    width,
    height,
    theme,
    place,
    mode,
    ...(item ? { item, account } : {}),
  });
  await frame.locator(mode === "inline" ? ".card" : ".shell").waitFor();
  await frame
    .locator(".skeleton")
    .first()
    .waitFor({ state: "detached", timeout: 5000 })
    .catch(() => undefined);
  await page.waitForTimeout(150);
  await page.screenshot({
    path: path.join(out, name),
    fullPage: mode === "inline",
  });
  const sideways = await scrollsSideways(page);
  const bad =
    sideways ||
    problems.console.length ||
    problems.pageErrors.length ||
    problems.foreign.length;
  if (bad) {
    failures += 1;
    console.log(`FAIL ${name}`, { sideways, ...problems });
  }
  await context.close();
}

try {
  for (const theme of ["light", "dark"])
    for (const width of WIDTHS)
      for (const place of PLACES)
        for (const mode of ["inline", "fullscreen"]) {
          await capture(
            { place, mode, width, theme },
            `${place}-${mode}-${width}-${theme}.png`,
          );
          if (place === "messages")
            await capture(
              { place, mode, width, theme, item: "c1", account: "acct-work" },
              `messages-open-${mode}-${width}-${theme}.png`,
            );
        }
} finally {
  await browser.close();
  server.close();
}
console.log(
  failures
    ? `${failures} pictures had a problem`
    : `pictures written to ${out}`,
);
process.exitCode = failures ? 1 : 0;
