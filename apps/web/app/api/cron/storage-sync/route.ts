import { NextResponse } from "next/server";
import { withError } from "@/utils/middleware";
import { hasCronSecret, hasPostCronSecret } from "@/utils/cron";
import { captureException } from "@/utils/error";
import prisma from "@/utils/prisma";
import { createRunClock } from "@/utils/engine/run-clock";
import type { StorageProvider } from "@/generated/prisma/client";
import type { Logger } from "@/utils/logger";
import { syncStorageForEmailAccount } from "@/utils/storage-ledger/run";
import { getPdsConfig } from "@/utils/mcp/pds";
import { isStorageProviderEnabled } from "@/utils/storage/oauth";
import { provisionMissingDrives } from "@/utils/mcp/drive-provisioning";

export const maxDuration = 300;

const ACCOUNT_BATCH = 20;
// Leaves room for the drive sweep and the answer within maxDuration.
const RUN_BUDGET_MS = 180 * 1000;

export const GET = withError("cron/storage-sync", async (request) => {
  if (!hasCronSecret(request)) {
    captureException(new Error("Unauthorized request: api/cron/storage-sync"));
    return new Response("Unauthorized", { status: 401 });
  }
  return NextResponse.json(await syncStaleAccounts(request.logger));
});

export const POST = withError("cron/storage-sync", async (request) => {
  if (!(await hasPostCronSecret(request))) {
    captureException(
      new Error("Unauthorized cron request: api/cron/storage-sync"),
    );
    return new Response("Unauthorized", { status: 401 });
  }
  return NextResponse.json(await syncStaleAccounts(request.logger));
});

// Least recently attempted mailboxes first, so repeated calls cover everyone
// and one broken space cannot keep its mailbox at the front for ever.
async function syncStaleAccounts(logger: Logger) {
  const startedAt = Date.now();
  const connections = await prisma.driveConnection.findMany({
    where: { isConnected: true },
    select: { emailAccountId: true },
    distinct: ["emailAccountId"],
  });
  const enabledProviders = (
    ["dropbox", "box"] satisfies StorageProvider[]
  ).filter(isStorageProviderEnabled);
  const storageConnections = await prisma.storageConnection.findMany({
    where: { isConnected: true, provider: { in: enabledProviders } },
    select: { emailAccountId: true },
    distinct: ["emailAccountId"],
  });
  // Only mailboxes that will really try Raven Drive count: otherwise one that
  // never records an attempt would keep a place at the front for ever.
  const ravenOn = getPdsConfig()
    ? { emailAccount: { user: { ravenDriveEnabled: true } } }
    : null;
  const ravenStates = ravenOn
    ? await prisma.storageSyncState.findMany({
        where: { source: "raven_drive", ...ravenOn },
        select: { emailAccountId: true },
      })
    : [];
  const teamMembers = ravenOn
    ? await prisma.orgTeamMember.findMany({
        where: {
          team: { spaceStatus: "READY", pdsDriveId: { not: null } },
          member: ravenOn,
        },
        select: { member: { select: { emailAccountId: true } } },
      })
    : [];
  const accountIds = [
    ...new Set([
      ...connections.map((c) => c.emailAccountId),
      ...storageConnections.map((c) => c.emailAccountId),
      ...ravenStates.map((s) => s.emailAccountId),
      ...teamMembers.map((t) => t.member.emailAccountId),
    ]),
  ];
  const states = await prisma.storageSyncState.groupBy({
    by: ["emailAccountId"],
    where: { emailAccountId: { in: accountIds } },
    _max: { lastAttemptAt: true },
  });
  const lastSync = new Map(
    states.map((s) => [s.emailAccountId, s._max.lastAttemptAt?.getTime() ?? 0]),
  );
  const due = accountIds
    .sort((a, b) => (lastSync.get(a) ?? 0) - (lastSync.get(b) ?? 0))
    .slice(0, ACCOUNT_BATCH);

  const clock = createRunClock(new Date(), undefined, RUN_BUDGET_MS);
  let synced = 0;
  let failed = 0;
  for (const emailAccountId of due) {
    if (clock.expired()) break;
    const outcomes = await syncStorageForEmailAccount({
      emailAccountId,
      includeRaven: false,
      logger: logger.with({ emailAccountId }),
      clock,
    }).catch((error) => {
      logger.error("Storage sync failed for mailbox", {
        emailAccountId,
        error,
      });
      return null;
    });
    if (outcomes) synced += 1;
    else failed += 1;
  }
  const remaining = maxDuration * 1000 - (Date.now() - startedAt) - 30_000;
  const driveProvisioning = await runDriveSweep(
    logger,
    Math.min(60_000, Math.max(0, remaining)),
  );
  return { accounts: synced + failed, synced, failed, driveProvisioning };
}

async function runDriveSweep(logger: Logger, budgetMs: number) {
  if (budgetMs <= 0) return { attempted: 0, ready: 0, failed: 0 };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      provisionMissingDrives({
        logger,
        deadline: Date.now() + budgetMs,
      }),
      new Promise<{ attempted: number; ready: number; failed: number }>(
        (resolve) => {
          timer = setTimeout(
            () => resolve({ attempted: 0, ready: 0, failed: 0 }),
            budgetMs,
          );
        },
      ),
    ]);
  } catch (error) {
    logger.error("Raven Drive provisioning sweep failed", { error });
    return { attempted: 0, ready: 0, failed: 0 };
  } finally {
    clearTimeout(timer);
  }
}
