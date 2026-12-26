import { expect } from "@playwright/test";
import { test } from "../playwright-test";
import { getEmailAccountId } from "../account-test-helpers";
import { capturePlaywrightCheckpoint } from "../playwright-evidence";

async function openToday(page: Parameters<typeof getEmailAccountId>[0]) {
  const emailAccountId = await getEmailAccountId(page, { timeout: 120_000 });
  await page.goto(`/${emailAccountId}/today`, {
    waitUntil: "domcontentloaded",
  });
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible({
    timeout: 60_000,
  });
  await expect(page.locator("main .animate-pulse")).toHaveCount(0, {
    timeout: 90_000,
  });
  return { emailAccountId };
}

const BLOCKS = ["Needs an answer", "Waiting on others", "Today", "New emails"];

test("shows the blocks in order on a computer, light and dark", async ({
  page,
}, testInfo) => {
  test.setTimeout(240_000);
  await page.setViewportSize({ width: 1280, height: 900 });
  await openToday(page);
  for (const name of BLOCKS) {
    await expect(
      page.getByRole("heading", { level: 2, name, exact: true }),
    ).toBeVisible({ timeout: 60_000 });
  }
  await expect(page.getByRole("button", { name: "Try again" })).toHaveCount(0, {
    timeout: 60_000,
  });
  await capturePlaywrightCheckpoint(page, testInfo, "today-computer-light");

  await page.emulateMedia({ colorScheme: "dark" });
  await page.evaluate(() => document.documentElement.classList.add("dark"));
  await capturePlaywrightCheckpoint(page, testInfo, "today-computer-dark");
});

test("fits a phone: one column, rows 44px high, room for the round button", async ({
  page,
}, testInfo) => {
  test.setTimeout(240_000);
  await page.setViewportSize({ width: 390, height: 844 });
  await openToday(page);
  await expect(
    page.getByRole("heading", { level: 2, name: "New emails", exact: true }),
  ).toBeVisible({ timeout: 60_000 });
  await expect(page.getByRole("button", { name: "Try again" })).toHaveCount(0, {
    timeout: 60_000,
  });

  const rows = page.getByRole("main").getByRole("listitem");
  const count = await rows.count();
  for (let index = 0; index < count; index++) {
    const box = await rows.nth(index).boundingBox();
    expect(box?.height ?? 0).toBeGreaterThanOrEqual(44);
  }
  const scrollWidth = await page.evaluate(
    () => document.documentElement.scrollWidth,
  );
  expect(scrollWidth).toBeLessThanOrEqual(390);
  await capturePlaywrightCheckpoint(page, testInfo, "today-phone-light");

  await page.evaluate(() => document.documentElement.classList.add("dark"));
  await capturePlaywrightCheckpoint(page, testInfo, "today-phone-dark");

  await page.keyboard.press("Tab");
  const focusedIsVisible = await page.evaluate(
    () => document.activeElement !== document.body,
  );
  expect(focusedIsVisible).toBe(true);
});
