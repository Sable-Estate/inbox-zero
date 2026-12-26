import { randomUUID } from "node:crypto";
import { expect } from "@playwright/test";
import { Client } from "pg";
import { test } from "../playwright-test";
import { capturePlaywrightCheckpoint } from "../playwright-evidence";
import { getEmailAccount } from "../account-test-helpers";
import { openSettings } from "./settings-test-helpers";

const PHONE_AGENT = "InboxApp/1.2 CFNetwork/1494 Darwin/23.4.0";
const MAC_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/130.0.0.0 Electron/33.0.0 Safari/537.36";

test("lists where you are signed in and ends one device with one click", async ({
  page,
}, testInfo) => {
  test.setTimeout(240_000);
  const { id: emailAccountId } = await getEmailAccount(page);
  const phoneId = `playwright-devices-${randomUUID()}`;
  const macId = `playwright-devices-${randomUUID()}`;

  await withClient(async (client) => {
    const owner = await client.query<{ userId: string }>(
      'SELECT "userId" FROM "EmailAccount" WHERE id = $1',
      [emailAccountId],
    );
    const userId = owner.rows[0]?.userId;
    if (!userId) throw new Error("The Playwright user was not found");
    for (const [id, agent] of [
      [phoneId, PHONE_AGENT],
      [macId, MAC_AGENT],
    ]) {
      await client.query(
        `INSERT INTO "Session" (id, "sessionToken", "userId", expires, "updatedAt", "userAgent")
         VALUES ($1, $2, $3, now() + interval '7 days', now(), $4)`,
        [id, randomUUID(), userId, agent],
      );
    }
  });

  try {
    await openSettings(page);
    const row = page
      .getByText("Devices and connected apps", { exact: true })
      .locator("xpath=ancestor::*[@data-slot='item'][1]");
    await row.getByRole("link", { name: "Open" }).click();

    await expect(
      page.getByRole("heading", { name: "Where you are signed in" }),
    ).toBeVisible({ timeout: 60_000 });
    await expect(page.getByText("This device", { exact: true })).toBeVisible();
    await expect(page.getByText("iPhone app")).toBeVisible();
    await expect(page.getByText("Mac app")).toBeVisible();
    await expect(
      page.getByText("AI apps stay connected when you sign a device out."),
    ).toBeVisible();
    await expect(
      page.getByRole("heading", { name: "AI apps", exact: true }),
    ).toBeVisible();
    await capturePlaywrightCheckpoint(page, testInfo, "devices-computer");

    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.getByText("iPhone app")).toBeVisible();
    const button = page.getByRole("button", { name: "Sign out" }).first();
    expect((await button.boundingBox())?.height).toBeGreaterThanOrEqual(44);
    await capturePlaywrightCheckpoint(page, testInfo, "devices-phone");

    await page
      .getByRole("listitem")
      .filter({ hasText: "iPhone app" })
      .getByRole("button", { name: "Sign out" })
      .click();
    await expect(page.getByText("iPhone app")).toBeHidden();
    await expect(page.getByRole("status")).toContainText(
      "Signed out. That device stops within a minute.",
    );
    await withClient(async (client) => {
      const left = await client.query(
        'SELECT id FROM "Session" WHERE id = ANY($1)',
        [[phoneId, macId]],
      );
      expect(left.rows.map((r) => r.id)).toEqual([macId]);
    });
  } finally {
    await withClient(async (client) => {
      await client.query('DELETE FROM "Session" WHERE id = ANY($1)', [
        [phoneId, macId],
      ]);
    });
  }
});

async function withClient<T>(callback: (client: Client) => Promise<T>) {
  const client = new Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try {
    return await callback(client);
  } finally {
    await client.end();
  }
}
