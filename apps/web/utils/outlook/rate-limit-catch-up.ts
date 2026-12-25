import type { Logger } from "@/utils/logger";
import { requestMailCheck } from "@/utils/mail-work/request";
import {
  markOutlookRateLimitCatchUp,
  takeOutlookRateLimitCatchUp,
} from "@/utils/redis/outlook-rate-limit-catch-up";

// Covers mail that arrived just before the first skipped notification.
const CATCH_UP_BUFFER_MS = 5 * 60 * 1000;

/**
 * Asks for a check of the mail whose notifications were skipped while Microsoft
 * was rate limiting the account. If the request can't be saved, the window is
 * put back so a later notification can ask again.
 */
export async function catchUpAfterOutlookRateLimit({
  emailAccountId,
  logger,
}: {
  emailAccountId: string;
  logger: Logger;
}) {
  const since = await takeOutlookRateLimitCatchUp(emailAccountId, logger);
  if (!since) return;

  const log = logger.with({ catchUpSince: since.toISOString() });
  try {
    await requestMailCheck({
      emailAccountId,
      from: new Date(since.getTime() - CATCH_UP_BUFFER_MS),
    });
    log.info("Mail check started for mail skipped during rate limit");
  } catch (error) {
    log.error("Failed to ask for mail skipped during rate limit", { error });
    await markOutlookRateLimitCatchUp({ emailAccountId, since, logger: log });
  }
}
