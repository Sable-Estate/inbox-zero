import { createHash } from "node:crypto";
import { createScopedLogger, type Logger } from "@/utils/logger";
import { redis } from "@/utils/redis";

const defaultLogger = createScopedLogger("redis/summary");

const SUMMARY_KEY_PREFIX = "summary";
const SUMMARY_TTL_SECONDS = 60 * 60 * 24 * 90;

export async function getSummary({
  emailAccountId,
  text,
  logger,
}: {
  emailAccountId: string;
  text: string;
  logger?: Logger;
}): Promise<string | null> {
  if (!emailAccountId || !text.trim()) return null;

  try {
    const cached = await redis.get<string>(
      getSummaryKey({ emailAccountId, text }),
    );
    return typeof cached === "string" && cached.trim() ? cached : null;
  } catch (error) {
    if (logger) {
      logger.warn("Failed to read cached summary", { error });
    } else {
      defaultLogger.warn("Failed to read cached summary", {
        emailAccountId,
        error,
      });
    }
    return null;
  }
}

export async function saveSummary({
  emailAccountId,
  text,
  summary,
  logger,
}: {
  emailAccountId: string;
  text: string;
  summary: string;
  logger?: Logger;
}): Promise<void> {
  if (!emailAccountId || !text.trim() || !summary.trim()) return;

  try {
    await redis.set(getSummaryKey({ emailAccountId, text }), summary, {
      ex: SUMMARY_TTL_SECONDS,
    });
  } catch (error) {
    if (logger) {
      logger.warn("Failed to save cached summary", { error });
    } else {
      defaultLogger.warn("Failed to save cached summary", {
        emailAccountId,
        error,
      });
    }
  }
}

function getSummaryKey({
  emailAccountId,
  text,
}: {
  emailAccountId: string;
  text: string;
}) {
  const hash = createHash("sha256").update(text).digest("hex");
  return `${SUMMARY_KEY_PREFIX}:${emailAccountId}:${hash}`;
}
