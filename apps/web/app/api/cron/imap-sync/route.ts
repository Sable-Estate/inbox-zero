import { NextResponse } from "next/server";
import { withError } from "@/utils/middleware";
import { hasCronSecret, hasPostCronSecret } from "@/utils/cron";
import { captureException } from "@/utils/error";
import type { Logger } from "@/utils/logger";
import { listImapMailboxesToSync, runImapSync } from "@/utils/imap/run-sync";

export const maxDuration = 300;

const CONCURRENCY = 5;

export const GET = withError("cron/imap-sync", async (request) => {
  if (!hasCronSecret(request)) {
    captureException(new Error("Unauthorized request: api/cron/imap-sync"));
    return new Response("Unauthorized", { status: 401 });
  }
  return NextResponse.json(await syncAll(request.logger));
});

export const POST = withError("cron/imap-sync", async (request) => {
  if (!(await hasPostCronSecret(request))) {
    captureException(
      new Error("Unauthorized cron request: api/cron/imap-sync"),
    );
    return new Response("Unauthorized", { status: 401 });
  }
  return NextResponse.json(await syncAll(request.logger));
});

async function syncAll(logger: Logger) {
  const ids = await listImapMailboxesToSync();
  const counts = { synced: 0, skipped: 0, failed: 0 };
  let next = 0;
  const worker = async () => {
    while (next < ids.length) {
      const emailAccountId = ids[next++];
      try {
        const result = await runImapSync({
          emailAccountId,
          logger: logger.with({ emailAccountId }),
        });
        if (result.status === "synced" && result.failedFolders.length > 0) {
          counts.failed++;
          logger.warn("IMAP sync failed", {
            emailAccountId,
            error: "ImapReadRefusedError",
          });
        } else if (result.status === "synced") counts.synced++;
        else counts.skipped++;
      } catch (error) {
        counts.failed++;
        logger.warn("IMAP sync failed", {
          emailAccountId,
          error: error instanceof Error ? error.name : "error",
        });
      }
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  return { mailboxes: ids.length, ...counts };
}
