import { expect } from "@playwright/test";
import { test } from "../playwright-test";
import { getEmailAccountId } from "../account-test-helpers";
import {
  type AutomationSettingsCleanup,
  cleanupAutomationSettings,
  getAutomationSettingsCard,
  getAutomationSettingsState,
  markAutomationOnboardingViewed,
  seedAutomationSettings,
} from "./automation-tabs-test-helpers";

let settingsCleanup: AutomationSettingsCleanup | undefined;

test.afterEach(async () => {
  if (settingsCleanup) await cleanupAutomationSettings(settingsCleanup);
  settingsCleanup = undefined;
});

test("persists personalization, drafting, and advanced settings", async ({
  page,
}) => {
  test.setTimeout(360_000);
  const emailAccountId = await getEmailAccountId(page);
  settingsCleanup = {
    ...(await seedAutomationSettings(emailAccountId)),
    emailAccountId,
  };
  await markAutomationOnboardingViewed(page);

  await page.goto(`/${emailAccountId}/automation?tab=settings`);
  await expect(
    page.getByRole("button", { name: "Settings", exact: true }),
  ).toHaveAttribute("data-selected", "true");

  for (const heading of [
    "Draft replies",
    "Draft confidence",
    "Writing style",
    "Personal instructions",
    "Email signature",
    "Draft knowledge base",
    "Learned patterns",
    "Sync to browser extension",
    "AI labels",
    "Multi-rule selection",
    "Include referral signature",
    "Allow hidden links in AI drafts",
    "Sensitive data protection",
  ]) {
    await expect(page.getByRole("heading", { name: heading })).toBeVisible({
      timeout: 60_000,
    });
  }

  const personalInstructionsItem = getAutomationSettingsCard(
    page,
    "Personal instructions",
  );
  await personalInstructionsItem.getByRole("button", { name: "Edit" }).click();
  const personalInstructionsDialog = page.getByRole("dialog", {
    name: "Personal instructions",
  });
  await personalInstructionsDialog
    .getByRole("textbox")
    .fill("I lead product. Keep replies concise and surface customer risks.");
  await personalInstructionsDialog
    .getByRole("button", { name: "Save" })
    .click();
  await expect
    .poll(() => getAutomationSettingsState(emailAccountId), {
      timeout: 60_000,
    })
    .toMatchObject({
      about: "I lead product. Keep replies concise and surface customer risks.",
    });

  const writingStyleItem = getAutomationSettingsCard(page, "Writing style");
  await writingStyleItem.getByRole("button", { name: "Edit" }).click();
  const writingStyleDialog = page.getByRole("dialog", {
    name: "Writing style",
  });
  await writingStyleDialog
    .locator('[contenteditable="true"]')
    .fill("Use short paragraphs, a warm tone, and direct recommendations.");
  await writingStyleDialog.getByRole("button", { name: "Save" }).click();
  await expect(
    page.getByText("Writing style saved!", { exact: true }),
  ).toBeVisible({ timeout: 60_000 });
  await expect
    .poll(() => getAutomationSettingsState(emailAccountId), {
      timeout: 60_000,
    })
    .toMatchObject({
      writingStyle:
        "Use short paragraphs, a warm tone, and direct recommendations.",
    });

  const draftConfidence = page.getByRole("combobox", {
    name: "Draft confidence",
  });
  await draftConfidence.click();
  await page.getByRole("option", { name: /High confidence/ }).click();
  await expect
    .poll(() => getAutomationSettingsState(emailAccountId), {
      timeout: 60_000,
    })
    .toMatchObject({ draftReplyConfidence: "HIGH_CONFIDENCE" });

  const aiLabelsItem = getAutomationSettingsCard(page, "AI labels");
  await expect(aiLabelsItem.getByRole("switch")).toBeChecked();
  await aiLabelsItem.getByRole("switch").click();
  await expect
    .poll(() => getAutomationSettingsState(emailAccountId), {
      timeout: 60_000,
    })
    .toMatchObject({ aiLabelsEnabled: false });

  const multiRuleItem = getAutomationSettingsCard(page, "Multi-rule selection");
  await multiRuleItem.getByRole("switch").click();
  await expect
    .poll(() => getAutomationSettingsState(emailAccountId), {
      timeout: 60_000,
    })
    .toMatchObject({ multiRuleSelectionEnabled: true });

  const referralItem = getAutomationSettingsCard(
    page,
    "Include referral signature",
  );
  await referralItem.getByRole("switch").click();
  await expect
    .poll(() => getAutomationSettingsState(emailAccountId), {
      timeout: 60_000,
    })
    .toMatchObject({ includeReferralSignature: true });

  const hiddenLinksItem = getAutomationSettingsCard(
    page,
    "Allow hidden links in AI drafts",
  );
  await hiddenLinksItem.getByRole("switch").click();
  await expect
    .poll(() => getAutomationSettingsState(emailAccountId), {
      timeout: 60_000,
    })
    .toMatchObject({ allowHiddenAiDraftLinks: true });

  const sensitiveData = page.getByRole("combobox", {
    name: "Sensitive data protection",
  });
  await sensitiveData.click();
  await page.getByRole("option", { name: /Block/ }).click();
  await expect
    .poll(() => getAutomationSettingsState(emailAccountId), {
      timeout: 60_000,
    })
    .toMatchObject({ sensitiveDataPolicy: "BLOCK" });

  await page.reload();
  await expect(draftConfidence).toContainText("High confidence", {
    timeout: 60_000,
  });
  await expect(aiLabelsItem.getByRole("switch")).not.toBeChecked();
  await expect(multiRuleItem.getByRole("switch")).toBeChecked();
  await expect(referralItem.getByRole("switch")).toBeChecked();
  await expect(hiddenLinksItem.getByRole("switch")).toBeChecked();
  await expect(sensitiveData).toContainText("Block");

  await expect(
    writingStyleItem.getByRole("button", { name: "Edit" }),
  ).toBeVisible({ timeout: 60_000 });
  await writingStyleItem.getByRole("button", { name: "Edit" }).click();
  await expect(
    writingStyleDialog.locator('[contenteditable="true"]'),
  ).toHaveText(
    "Use short paragraphs, a warm tone, and direct recommendations.",
  );
  await page.keyboard.press("Escape");

  await personalInstructionsItem.getByRole("button", { name: "Edit" }).click();
  await expect(personalInstructionsDialog.getByRole("textbox")).toHaveValue(
    "I lead product. Keep replies concise and surface customer risks.",
  );
});

test("shows AI labels off and disabled without AI access", async ({
  page,
}, testInfo) => {
  test.setTimeout(360_000);
  const emailAccountId = await getEmailAccountId(page);
  settingsCleanup = {
    ...(await seedAutomationSettings(emailAccountId)),
    emailAccountId,
  };
  await markAutomationOnboardingViewed(page);
  await page.route("**/api/user/me", async (route) => {
    const response = await route.fetch();
    const user = await response.json();
    await route.fulfill({
      response,
      json: {
        ...user,
        hasAiApiKey: false,
        premium: {
          ...user.premium,
          tier: "PRO_MONTHLY",
          stripeSubscriptionStatus: "active",
          adminGrantTier: null,
          adminGrantExpiresAt: null,
        },
      },
    });
  });

  await page.goto(`/${emailAccountId}/automation?tab=settings`);
  const aiLabelsItem = getAutomationSettingsCard(page, "AI labels");
  await expect(aiLabelsItem.getByRole("switch")).not.toBeChecked({
    timeout: 60_000,
  });
  await expect(aiLabelsItem.getByRole("switch")).toBeDisabled();
  await expect(
    aiLabelsItem.getByText("AI labels need AI access on your plan."),
  ).toBeVisible();
  await expect(aiLabelsItem.getByText(/Goes on|keep working/)).toHaveCount(0);
  await aiLabelsItem.scrollIntoViewIfNeeded();
  await page.screenshot({
    path: testInfo.outputPath("ai-labels-no-access-desktop.png"),
  });

  await page.setViewportSize({ width: 390, height: 844 });
  await aiLabelsItem.scrollIntoViewIfNeeded();
  await page.screenshot({
    path: testInfo.outputPath("ai-labels-no-access-phone.png"),
  });

  // The stored value stays on.
  await expect
    .poll(() => getAutomationSettingsState(emailAccountId))
    .toMatchObject({ aiLabelsEnabled: true });
});
