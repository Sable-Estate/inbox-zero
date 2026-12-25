import { NextResponse } from "next/server";
import { withError } from "@/utils/middleware";
import { hasCronSecret, hasPostCronSecret } from "@/utils/cron";
import { captureException } from "@/utils/error";
import prisma from "@/utils/prisma";
import type { Logger } from "@/utils/logger";
import { syncStorageForEmailAccount } from "@/utils/storage-ledger/run";
import { provisionMissingDrives } from "@/utils/mcp/drive-provisioning";

export const maxDuration = 300;

const ACCOUNT_BATCH = 20;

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

// Oldest-synced mailboxes first, so repeated calls cover everyone.
async function syncStaleAccounts(logger: Logger) {
  const driveProvisioning = await provisionMissingDrives({ logger });
  const connections = await prisma.driveConnection.findMany({
    where: { isConnected: true },
    select: { emailAccountId: true },
    distinct: ["emailAccountId"],
  });
  const storageConnections = await prisma.storageConnection.findMany({
    where: { isConnected: true },
    select: { emailAccountId: true },
    distinct: ["emailAccountId"],
  });
  const ravenStates = await prisma.storageSyncState.findMany({
    where: { source: "raven_drive" },
    select: { emailAccountId: true },
  });
  const accountIds = [
    ...new Set([
      ...connections.map((c) => c.emailAccountId),
      ...storageConnections.map((c) => c.emailAccountId),
      ...ravenStates.map((s) => s.emailAccountId),
    ]),
  ];
  const states = await prisma.storageSyncState.groupBy({
    by: ["emailAccountId"],
    where: { emailAccountId: { in: accountIds } },
    _min: { lastSyncAt: true },
  });
  const lastSync = new Map(
    states.map((s) => [s.emailAccountId, s._min.lastSyncAt?.getTime() ?? 0]),
  );
  const due = accountIds
    .sort((a, b) => (lastSync.get(a) ?? 0) - (lastSync.get(b) ?? 0))
    .slice(0, ACCOUNT_BATCH);

  let synced = 0;
  let failed = 0;
  for (const emailAccountId of due) {
    const outcomes = await syncStorageForEmailAccount({
      emailAccountId,
      includeRaven: false,
      logger: logger.with({ emailAccountId }),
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
  return { accounts: due.length, synced, failed, driveProvisioning };
}
