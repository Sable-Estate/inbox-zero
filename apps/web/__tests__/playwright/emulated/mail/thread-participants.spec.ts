import { expect } from "@playwright/test";
import { capturePlaywrightCheckpoint } from "../playwright-evidence";
import { test } from "../playwright-test";
import { conversationWithSubject, openMail } from "./mail-test-helpers";

for (const theme of ["light", "dark"] as const) {
  test(`shows everyone on a thread, its files and a contact list in ${theme} mode`, async ({
    page,
  }, testInfo) => {
    await page.emulateMedia({ colorScheme: theme });
    await page.addInitScript(
      (value) => localStorage.setItem("theme", value),
      theme,
    );
    // The people lookup needs the engine, which is not hosted here.
    await page.route("**/api/user/people?*", (route) => route.abort());
    const { conversations } = await openMail(page);
    await conversationWithSubject(
      page,
      conversations,
      "Reader Visual Message",
    ).click();

    await page.getByRole("button", { name: "Everyone on this thread" }).click();
    await expect(
      page.getByRole("heading", { name: "Everyone on this thread" }),
    ).toBeVisible();
    await expect(page.getByTitle("reader-preview.png").first()).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Write to them" }),
    ).toBeVisible();
    await expect(
      page.getByRole("link", { name: "Other threads" }).first(),
    ).toBeVisible();
    await capturePlaywrightCheckpoint(page, testInfo, `${theme}-thread-people`);
  });
}
