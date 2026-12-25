import type {
  EvictExpiredContentInput,
  EvictExpiredContentResult,
} from "@inboxzero/mail-core/ports/mail-store";
import {
  EXPIRED_CONTENT_BATCH_SIZE,
  messageContentRetentionCutoffMs,
} from "@inboxzero/mail-core/retention";
import type { SqliteDriver } from "./driver";
import {
  clearSearchIndex,
  indexMessageContentsBatch,
} from "./message-search-index";

export async function evictReplaceableMessageContent(
  driver: SqliteDriver,
): Promise<{ evictedBodies: number }> {
  return driver.write(async (tx) => {
    const before = await tx.query("SELECT COUNT(*) AS n FROM message_content");
    const evictedBodies = Number(before[0]?.n ?? 0);
    if (evictedBodies === 0) return { evictedBodies: 0 };
    await tx.execute("DELETE FROM message_content");
    await clearSearchIndex(tx);
    await tx.execute(
      `UPDATE coverage SET content = 'partial', indexed_content = 'partial'`,
    );
    await tx.execute(
      "UPDATE profile_state SET sequence = sequence + 1 WHERE id = 1",
    );
    return { evictedBodies };
  });
}

export async function evictExpiredMessageContent(
  driver: SqliteDriver,
  input: EvictExpiredContentInput,
): Promise<EvictExpiredContentResult> {
  const batchSize = clampBatchSize(input.batchSize);
  const receivedCutoffMs = messageContentRetentionCutoffMs(input.nowMs);
  return driver.write(async (tx) => {
    const candidates = await tx.query(
      `SELECT c.account_id, c.message_id, m.subject, m.preview, m.from_address
       FROM message_content c
       JOIN messages m
         ON m.account_id = c.account_id AND m.message_id = c.message_id
       WHERE m.received_at_ms < ?
       ORDER BY m.received_at_ms ASC, c.account_id ASC, c.message_id ASC
       LIMIT ?`,
      [receivedCutoffMs, batchSize + 1],
    );
    const batch = candidates.slice(0, batchSize);
    if (batch.length === 0) {
      return { evictedBodies: 0, remaining: false, accountIds: [] };
    }
    const remaining = candidates.length > batchSize;
    const byAccount = groupByAccount(batch);
    const accountIds = [...byAccount.keys()];

    for (const [accountId, rows] of byAccount) {
      const placeholders = rows.map(() => "?").join(", ");
      await tx.execute(
        `DELETE FROM message_content
         WHERE account_id = ? AND message_id IN (${placeholders})`,
        [accountId, ...rows.map((row) => row.messageId)],
      );
      await indexMessageContentsBatch(
        tx,
        rows.map((row) => ({
          key: { accountId, messageId: row.messageId },
          content: { html: null, text: null },
          metadata: {
            subject: row.subject,
            preview: row.preview,
            from: row.from,
          },
        })),
      );
    }

    const accountPlaceholders = accountIds.map(() => "?").join(", ");
    await tx.execute(
      `UPDATE coverage
       SET content = 'partial', indexed_content = 'partial'
       WHERE account_id IN (${accountPlaceholders})
         AND (content != 'partial' OR indexed_content != 'partial')`,
      accountIds,
    );
    await tx.execute(
      "UPDATE profile_state SET sequence = sequence + 1 WHERE id = 1",
    );
    return { evictedBodies: batch.length, remaining, accountIds };
  });
}

type EvictionRow = {
  accountId: string;
  messageId: string;
  subject: string;
  preview: string;
  from: string;
};

function clampBatchSize(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 1) {
    return EXPIRED_CONTENT_BATCH_SIZE;
  }
  return Math.floor(value);
}

function groupByAccount(
  rows: Array<Record<string, import("./driver").SqlValue>>,
): Map<string, EvictionRow[]> {
  const byAccount = new Map<string, EvictionRow[]>();
  for (const row of rows) {
    const accountId = String(row.account_id);
    const list = byAccount.get(accountId) ?? [];
    list.push({
      accountId,
      messageId: String(row.message_id),
      subject: String(row.subject ?? ""),
      preview: String(row.preview ?? ""),
      from: String(row.from_address ?? ""),
    });
    byAccount.set(accountId, list);
  }
  return byAccount;
}
