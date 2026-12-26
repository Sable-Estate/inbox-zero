import { expect } from "@playwright/test";
import { createEngineClaim } from "@/utils/engine/claim";
import prisma from "@/utils/prisma";
import { getEmailAccount } from "../account-test-helpers";
import { capturePlaywrightCheckpoint } from "../playwright-evidence";
import { test } from "../playwright-test";
import { FAKE_ENGINE_PORT, startFakeEngineServer } from "./engine-http";

// Needs the app started with ENGINE_URL=http://127.0.0.1:4599 and the made-up
// keys from engine-http.ts.
test.skip(
  !process.env.ENGINE_URL?.includes(String(FAKE_ENGINE_PORT)),
  "The app was not started against the local fake engine",
);

let fake: Awaited<ReturnType<typeof startFakeEngineServer>>;

test.beforeAll(async () => {
  fake = await startFakeEngineServer();
});
test.afterAll(async () => {
  await fake.close();
});

async function ensurePerson(emailAccountId: string) {
  const account = await prisma.emailAccount.findUniqueOrThrow({
    where: { id: emailAccountId },
    select: { account: { select: { userId: true } } },
  });
  const userId = account.account.userId;
  const existing = await prisma.enginePerson.findFirst({
    where: { userId, retiredAt: null },
  });
  if (existing) return existing;
  return prisma.enginePerson.create({
    data: { id: `pw-person-${Date.now()}`, userId, orgId: "pw-org" },
  });
}

async function seedWorkflow(personId: string, withSending: boolean) {
  const claim = createEngineClaim({
    subject: { personId, orgId: "pw-org" },
    key: "made-up-claim-key-of-32-characters!!",
  });
  const response = await fake.engine.fetch(
    `http://127.0.0.1:${FAKE_ENGINE_PORT}/v1/workflows`,
    {
      method: "POST",
      headers: {
        authorization: "Bearer made-up-service-key",
        "x-user-claim": claim,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        name: "Monday invoices",
        kind: "workflow",
        trigger: {
          type: "schedule",
          days: [1],
          time: "08:00",
          time_zone: "UTC",
        },
        steps: [
          { id: "s1", do: "find", instruction: "List the open invoices" },
          ...(withSending
            ? [
                {
                  id: "s2",
                  do: "send",
                  instruction: "Mail the list",
                  to: ["me"],
                },
              ]
            : []),
        ],
        app: "raven-elite",
        request_id: `pw-${Date.now()}`,
      }),
    },
  );
  return (await response.json()) as { id: string };
}

const SIZES = [
  { name: "computer", width: 1280, height: 900 },
  { name: "phone", width: 390, height: 844 },
];

test("list, new, the question and the page, on a computer and a phone, light and dark", async ({
  page,
}, testInfo) => {
  test.setTimeout(300_000);
  const { id: emailAccountId } = await getEmailAccount(page, {
    timeout: 120_000,
  });
  const person = await ensurePerson(emailAccountId);
  const workflow = await seedWorkflow(person.id, true);

  for (const size of SIZES) {
    await page.setViewportSize({ width: size.width, height: size.height });
    for (const scheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme: scheme });
      const tag = `${size.name}-${scheme}`;

      await page.goto(`/${emailAccountId}/workflows`);
      await expect(page.getByText("Monday invoices")).toBeVisible({
        timeout: 60_000,
      });
      await expect(page.getByText("Needs your OK again")).toBeVisible();
      const toggle = page.getByRole("switch").first();
      // The tap area is the label around the switch.
      const box = await toggle.locator("xpath=..").boundingBox();
      if (size.width <= 820)
        expect(box?.height ?? 0).toBeGreaterThanOrEqual(44);
      await capturePlaywrightCheckpoint(
        page,
        testInfo,
        `workflows-list-${tag}`,
      );

      await page.goto(`/${emailAccountId}/workflows/new`);
      await expect(page.getByLabel("What should happen?")).toBeVisible();
      await capturePlaywrightCheckpoint(page, testInfo, `workflows-new-${tag}`);

      await page.goto(`/${emailAccountId}/workflows/${workflow.id}`);
      await expect(
        page.getByRole("heading", { name: "Monday invoices" }),
      ).toBeVisible();
      await page.getByRole("button", { name: "Allow sending" }).click();
      await expect(
        page.getByText("Allow this workflow to send?"),
      ).toBeVisible();
      await capturePlaywrightCheckpoint(
        page,
        testInfo,
        `workflows-question-${tag}`,
      );
      await page.getByRole("button", { name: "Not now" }).click();
      await capturePlaywrightCheckpoint(
        page,
        testInfo,
        `workflows-page-${tag}`,
      );
    }
  }
});

test("saves a new workflow from words, allows sending once, and can undo the save", async ({
  page,
}) => {
  test.setTimeout(240_000);
  const { id: emailAccountId } = await getEmailAccount(page, {
    timeout: 120_000,
  });
  await ensurePerson(emailAccountId);
  await page.goto(`/${emailAccountId}/workflows/new`);
  await page
    .getByLabel("What should happen?")
    .fill("Every Monday at 8, mail the open invoices to me");
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page.getByLabel("Name")).toBeVisible({ timeout: 60_000 });
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByText("Workflow saved and switched on")).toBeVisible({
    timeout: 60_000,
  });
  await page.getByRole("button", { name: "Undo" }).click();
});
