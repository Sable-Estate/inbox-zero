// @vitest-environment node
import type { Browser } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  ALLOW_NO_BROWSER,
  findChromium,
  launchChromium,
  openFrame,
  scrollsSideways,
} from "../demo/browser.mjs";
import { FRAME_SANDBOX, startDemo, VIEWER_CSP } from "../demo/serve.mjs";

const available = Boolean(findChromium());
// A machine without Chromium fails these tests; only this one setting allows a skip.
const mayDoWithout = process.env[ALLOW_NO_BROWSER] === "1";

describe.skipIf(available || mayDoWithout)(
  "Chromium for the browser tests",
  () => {
    it("is found", () => {
      expect(
        findChromium(),
        `No Chromium found. Install one, set CHROMIUM_PATH, or set ${ALLOW_NO_BROWSER}=1 to skip these tests on purpose.`,
      ).toBeTruthy();
    });
  },
);
type HostLog = {
  links: string[];
  contexts: string[];
  modes: string[];
  mock: {
    state: {
      sends: number;
      calls: { name: string; args: Record<string, unknown> }[];
    };
  };
};

describe.skipIf(!available)("the viewer in Chromium", () => {
  let browser: Browser;
  let origin = "";
  let close: () => void = () => undefined;

  beforeAll(async () => {
    const demo = await startDemo();
    origin = demo.origin;
    close = () => demo.server.close();
    browser = await launchChromium();
  }, 60_000);
  afterAll(async () => {
    await browser?.close();
    close();
  });

  const logOf = (page: import("playwright-core").Page) =>
    page.evaluate(() => {
      const log = (window as unknown as { __host: { log: HostLog } }).__host
        .log;
      return {
        links: log.links,
        contexts: log.contexts,
        modes: log.modes,
        sends: log.mock.state.sends,
        calls: log.mock.state.calls.map((c) => c.name),
      };
    });

  it("gets the same content policy and frame sandbox as from a real host", async () => {
    const answer = await fetch(`${origin}/viewer.html`);
    const policy = answer.headers.get("content-security-policy") ?? "";
    expect(policy).toBe(VIEWER_CSP);
    expect(policy).toContain("connect-src 'none'");
    expect(policy).toContain("default-src 'none'");
    const { page, context } = await openFrame(browser, origin, {
      width: 390,
      place: "today",
      mode: "inline",
    });
    expect(await page.locator("#view").getAttribute("sandbox")).toBe(
      FRAME_SANDBOX,
    );
    await context.close();
  });

  it("never scrolls sideways, logs no error and asks no other address, at 320, 390 and 1280 px, light and dark", async () => {
    for (const theme of ["light", "dark"])
      for (const width of [320, 390, 1280])
        for (const [place, mode] of [
          ["emails", "fullscreen"],
          ["today", "inline"],
          ["files", "fullscreen"],
        ]) {
          const { page, frame, context, problems } = await openFrame(
            browser,
            origin,
            { width, height: width > 700 ? 800 : 844, theme, place, mode },
          );
          await frame.locator(mode === "inline" ? ".card" : ".shell").waitFor();
          await page.waitForTimeout(400);
          expect(
            await scrollsSideways(page),
            `${place} ${mode} ${width} ${theme}`,
          ).toBe(false);
          expect(problems, `${place} ${mode} ${width} ${theme}`).toEqual({
            console: [],
            pageErrors: [],
            foreign: [],
          });
          await context.close();
        }
  }, 120_000);

  it("shows an inline card of at most four rows and two buttons, with buttons of 44 px", async () => {
    const { frame, context } = await openFrame(browser, origin, {
      width: 390,
      place: "emails",
      mode: "inline",
    });
    await frame.locator(".card-rows .row").first().waitFor();
    expect(await frame.locator(".card-rows .row").count()).toBeLessThanOrEqual(
      4,
    );
    expect(
      await frame.locator(".card-actions .btn").count(),
    ).toBeLessThanOrEqual(2);
    for (const box of await frame
      .locator(".card-actions .btn")
      .evaluateAll((nodes) =>
        nodes.map((n) => n.getBoundingClientRect().height),
      ))
      expect(box).toBeGreaterThanOrEqual(44);
    await context.close();
  });

  it("asks the host for full screen from Open, and the card stays usable where the host has none", async () => {
    const full = await openFrame(browser, origin, {
      width: 390,
      place: "emails",
      mode: "inline",
    });
    await full.frame.getByRole("button", { name: "Open", exact: true }).click();
    await full.frame.locator(".shell").waitFor();
    expect((await logOf(full.page)).modes).toContain("fullscreen");
    await full.context.close();

    const none = await openFrame(browser, origin, {
      width: 390,
      place: "emails",
      mode: "inline",
      fullscreen: "no",
    });
    await none.frame.locator(".card-rows .row").first().waitFor();
    expect(
      await none.frame
        .getByRole("button", { name: "Open", exact: true })
        .count(),
    ).toBe(0);
    await none.frame.locator(".card-rows .row").first().click();
    await none.page.waitForTimeout(200);
    expect((await logOf(none.page)).links.length).toBe(1);
    await none.context.close();
  });

  it("reads a mail without running its script or loading its picture, and tells the model what is open", async () => {
    const { page, frame, context, problems } = await openFrame(
      browser,
      origin,
      { width: 390, place: "emails", mode: "fullscreen" },
    );
    await frame.getByRole("button", { name: /Harbor lease/ }).click();
    await frame.locator(".mail-html").waitFor();
    expect(await frame.locator(".mail-html script").count()).toBe(0);
    expect(await frame.locator(".mail-html img").count()).toBe(0);
    expect(
      await frame.getByRole("button", { name: "Show pictures" }).count(),
    ).toBe(1);
    expect(
      await frame
        .locator("body")
        .evaluate(() => (window as unknown as { __pwned?: boolean }).__pwned),
    ).toBeUndefined();
    expect(problems.foreign).toEqual([]);
    const log = await logOf(page);
    expect(log.contexts.some((line) => line.includes("thread id t1"))).toBe(
      true,
    );
    expect(log.contexts.join(" ")).not.toContain("Harbor lease");
    await frame.getByRole("button", { name: "Show pictures" }).click();
    await page.waitForTimeout(200);
    expect((await logOf(page)).links[0]).toContain(
      "/acct-work/mail?thread-id=t1",
    );
    await context.close();
  });

  it("archives at once and takes it back with Undo", async () => {
    const { page, frame, context } = await openFrame(browser, origin, {
      width: 390,
      place: "emails",
      mode: "fullscreen",
    });
    await frame.getByRole("button", { name: /Saturday sailing/ }).click();
    await frame.getByRole("button", { name: "Archive" }).click();
    await frame.getByRole("status").getByText("Archived").waitFor();
    await frame
      .getByRole("button", { name: /Saturday sailing/ })
      .waitFor({ state: "detached" });
    await frame.getByRole("button", { name: "Undo" }).click();
    await frame.getByRole("button", { name: /Saturday sailing/ }).waitFor();
    const calls = (await logOf(page)).calls.filter(
      (name) => name === "change_mail",
    );
    expect(calls).toHaveLength(2);
    await context.close();
  });

  it("sends once, with Sending and then Sent, even when the first answer is lost", async () => {
    const { page, frame, context } = await openFrame(browser, origin, {
      width: 390,
      place: "emails",
      mode: "fullscreen",
      drop: "1",
    });
    await frame.getByRole("button", { name: /Harbor lease/ }).click();
    await frame.getByRole("button", { name: "Reply", exact: true }).click();
    await frame.getByLabel("Message").fill("Section 3 is fine for me.");
    await frame.getByRole("button", { name: "Send", exact: true }).click();
    await frame.getByText("Sending", { exact: true }).waitFor();
    await frame.getByText("Sent", { exact: true }).waitFor({ timeout: 40_000 });
    expect((await logOf(page)).sends).toBe(1);
    await context.close();
  }, 60_000);

  it("says Save draft instead of Send when the link cannot send, and sends nothing", async () => {
    const { page, frame, context } = await openFrame(browser, origin, {
      width: 390,
      place: "emails",
      mode: "fullscreen",
      send: "no",
    });
    await frame.getByRole("button", { name: "New" }).click();
    await frame.getByLabel("To").fill("pat@family.example.test");
    await frame.getByLabel("Subject").fill("Dinner");
    await frame.getByLabel("Message").fill("Seven works.");
    expect(
      await frame.getByRole("button", { name: "Send", exact: true }).count(),
    ).toBe(0);
    await frame.getByRole("button", { name: "Save draft" }).click();
    await frame.getByText("Draft saved").waitFor();
    const log = await logOf(page);
    expect(log.calls).toContain("save_mail_draft");
    expect(log.calls).not.toContain("send_mail");
    await context.close();
  });

  it("keeps a draft when the view is left, and offers it again", async () => {
    const { frame, context } = await openFrame(browser, origin, {
      width: 390,
      place: "emails",
      mode: "fullscreen",
    });
    await frame.getByRole("button", { name: "New" }).click();
    await frame.getByLabel("To").fill("pat@family.example.test");
    await frame.getByLabel("Message").fill("Seven works.");
    await frame.getByRole("button", { name: "Back" }).click();
    await frame.getByText("You have a draft waiting.").waitFor();
    await frame.getByRole("button", { name: "Continue" }).click();
    expect(await frame.getByLabel("To").inputValue()).toBe(
      "pat@family.example.test",
    );
    expect(await frame.getByLabel("Message").inputValue()).toBe("Seven works.");
    await context.close();
  });

  it("opens the item that was asked for: a conversation inline and in full screen, and a file", async () => {
    const card = await openFrame(browser, origin, {
      width: 390,
      place: "emails",
      mode: "inline",
      item: "t1",
      account: "acct-work",
    });
    await card.frame.locator(".card-rows .row").first().waitFor();
    expect(await card.frame.locator(".card-rows .row").count()).toBe(1);
    expect(
      await card.frame.locator(".card-rows .row").first().innerText(),
    ).toContain("Harbor lease");
    await card.frame.getByRole("button", { name: "Open", exact: true }).click();
    await card.frame.locator(".reader-subject").waitFor();
    expect(await card.frame.locator(".reader-subject").innerText()).toContain(
      "Harbor lease",
    );
    await card.context.close();

    const file = await openFrame(browser, origin, {
      width: 390,
      place: "files",
      mode: "fullscreen",
      item: "f-notes",
    });
    await file.frame.locator(".preview-text").waitFor();
    await file.context.close();
  });

  it("opens a text file inside the viewer and makes a share link", async () => {
    const { frame, context } = await openFrame(browser, origin, {
      width: 390,
      place: "files",
      mode: "fullscreen",
    });
    await frame.getByRole("button", { name: /Meeting notes/ }).click();
    await frame.locator(".preview-text").waitFor();
    expect(await frame.locator(".preview-text").innerText()).toContain(
      "Lease terms agreed",
    );
    await frame.getByRole("button", { name: "Share link" }).click();
    await frame.locator("#share-url").waitFor();
    expect(await frame.locator("#share-url").inputValue()).toContain(
      "https://share.example.test/",
    );
    await context.close();
  });
});
