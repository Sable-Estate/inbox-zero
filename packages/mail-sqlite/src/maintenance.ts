import type { ConversationKey } from "@inboxzero/mail-core/identities";
import { PENDING_EFFECT_STATUSES } from "@inboxzero/mail-core/operations";
import type {
  EvictExpiredContentInput,
  EvictExpiredContentResult,
} from "@inboxzero/mail-core/ports/mail-store";
import {
  EXPIRED_CONTENT_BATCH_SIZE,
  messageContentRetentionCutoffMs,
  recentlyOpenedRetentionCutoffMs,
} from "@inboxzero/mail-core/retention";
import type { SqlTransaction, SqlValue, SqliteDriver } from "./driver";
import {
  clearSearchIndex,
  indexMessageContentsBatch,
} from "./message-search-index";

export const WAITING_OPERATION_STATUSES = [
  "preparing",
  ...PENDING_EFFECT_STATUSES,
] as const;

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
  const openedCutoffMs = recentlyOpenedRetentionCutoffMs(input.nowMs);
  const clockNowMs = input.clockNowMs ?? input.nowMs;
  return driver.write(async (tx) => {
    await tx.execute(
      `UPDATE message_content
       SET last_opened_at_ms = ?
       WHERE last_opened_at_ms > ?`,
      [clockNowMs, clockNowMs],
    );
    const protection = await loadEvictionProtection(
      tx,
      input.openConversations,
    );
    const whereClauses = [
      "m.received_at_ms < ?",
      "m.in_draft = 0",
      "(c.last_opened_at_ms IS NULL OR c.last_opened_at_ms < ?)",
    ];
    const bindings: SqlValue[] = [receivedCutoffMs, openedCutoffMs];

    if (protection.conversations.length > 0) {
      whereClauses.push(
        `(m.account_id, m.conversation_id) NOT IN (
          SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]')
          FROM json_each(?)
        )`,
      );
      bindings.push(JSON.stringify(protection.conversations));
    }
    if (protection.messages.length > 0) {
      whereClauses.push(
        `(m.account_id, m.message_id) NOT IN (
          SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]')
          FROM json_each(?)
        )`,
      );
      bindings.push(JSON.stringify(protection.messages));
    }
    if (protection.hasWaitingOperations) {
      const statusPlaceholders = WAITING_OPERATION_STATUSES.map(() => "?").join(
        ", ",
      );
      whereClauses.push(
        `NOT EXISTS (
          SELECT 1
          FROM operations o
          JOIN operation_targets t
            ON t.account_id = o.account_id AND t.command_id = o.command_id
          WHERE o.status IN (${statusPlaceholders})
            AND o.account_id = m.account_id
            AND t.message_id = m.message_id
        )`,
      );
      bindings.push(...WAITING_OPERATION_STATUSES);
      whereClauses.push(
        `NOT EXISTS (
          SELECT 1
          FROM operations o
          JOIN operation_conversations oc
            ON oc.account_id = o.account_id AND oc.command_id = o.command_id
          WHERE o.status IN (${statusPlaceholders})
            AND o.account_id = m.account_id
            AND oc.conversation_id = m.conversation_id
        )`,
      );
      bindings.push(...WAITING_OPERATION_STATUSES);
      whereClauses.push(
        `NOT EXISTS (
          SELECT 1
          FROM operations o
          WHERE o.status IN (${statusPlaceholders})
            AND o.account_id = m.account_id
            AND (
              o.sent_message_id = m.message_id
              OR json_extract(o.payload_json, '$.replyToMessageId') = m.message_id
              OR json_extract(o.payload_json, '$.replyToConversationId') = m.conversation_id
            )
        )`,
      );
      bindings.push(...WAITING_OPERATION_STATUSES);
    }

    const candidates = await tx.query(
      `SELECT c.account_id, c.message_id, m.conversation_id, m.subject, m.preview, m.from_address
       FROM message_content c
       JOIN messages m
         ON m.account_id = c.account_id AND m.message_id = c.message_id
       WHERE ${whereClauses.join(" AND ")}
       ORDER BY m.received_at_ms ASC, m.account_id ASC, m.message_id ASC
       LIMIT ?`,
      [...bindings, batchSize + 1],
    );
    const batch = candidates.slice(0, batchSize);
    if (batch.length === 0) {
      return {
        evictedBodies: 0,
        remaining: false,
        accountIds: [],
        conversationIds: [],
      };
    }
    const remaining = candidates.length > batchSize;
    const byAccount = groupByAccount(batch);
    const accountIds = [...byAccount.keys()];
    const conversationIds = [
      ...new Set(batch.map((row) => String(row.conversation_id))),
    ];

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
    return {
      evictedBodies: batch.length,
      remaining,
      accountIds,
      conversationIds,
    };
  });
}

export async function loadProtectedReferences(
  tx: SqlTransaction,
  accountId: string,
  openConversations?: readonly ConversationKey[],
): Promise<{
  conversationIds: Set<string>;
  messageIds: Set<string>;
}> {
  const conversationIds = new Set<string>();
  const messageIds = new Set<string>();

  for (const key of openConversations ?? []) {
    if (key.accountId === accountId) conversationIds.add(key.conversationId);
  }

  const drafts = await tx.query(
    "SELECT content_json FROM drafts WHERE account_id = ?",
    [accountId],
  );
  for (const row of drafts) {
    collectDraftReferences(row.content_json, conversationIds, messageIds);
  }

  const statusPlaceholders = WAITING_OPERATION_STATUSES.map(() => "?").join(
    ", ",
  );
  const waiting = await tx.query(
    `SELECT command_id, sent_message_id, payload_json
     FROM operations
     WHERE account_id = ? AND status IN (${statusPlaceholders})`,
    [accountId, ...WAITING_OPERATION_STATUSES],
  );
  if (waiting.length > 0) {
    for (const row of waiting) {
      if (row.sent_message_id != null) {
        messageIds.add(String(row.sent_message_id));
      }
      collectOperationPayloadReferences(
        row.payload_json,
        conversationIds,
        messageIds,
      );
    }
    const targetRows = await tx.query(
      `SELECT t.message_id
       FROM operations o
       JOIN operation_targets t
         ON t.account_id = o.account_id AND t.command_id = o.command_id
       WHERE o.account_id = ? AND o.status IN (${statusPlaceholders})`,
      [accountId, ...WAITING_OPERATION_STATUSES],
    );
    for (const row of targetRows) messageIds.add(String(row.message_id));

    const convRows = await tx.query(
      `SELECT oc.conversation_id
       FROM operations o
       JOIN operation_conversations oc
         ON oc.account_id = o.account_id AND oc.command_id = o.command_id
       WHERE o.account_id = ? AND o.status IN (${statusPlaceholders})`,
      [accountId, ...WAITING_OPERATION_STATUSES],
    );
    for (const row of convRows)
      conversationIds.add(String(row.conversation_id));
  }

  return { conversationIds, messageIds };
}

type EvictionRow = {
  accountId: string;
  messageId: string;
  subject: string;
  preview: string;
  from: string;
};

async function loadEvictionProtection(
  tx: SqlTransaction,
  openConversations?: readonly ConversationKey[],
): Promise<{
  conversations: Array<[string, string]>;
  messages: Array<[string, string]>;
  hasWaitingOperations: boolean;
}> {
  const conversationSet = new Set<string>();
  const conversations: Array<[string, string]> = [];
  const messageSet = new Set<string>();
  const messages: Array<[string, string]> = [];

  const addConversation = (accountId: string, conversationId: string) => {
    const key = `${accountId}\0${conversationId}`;
    if (conversationSet.has(key)) return;
    conversationSet.add(key);
    conversations.push([accountId, conversationId]);
  };
  const addMessage = (accountId: string, messageId: string) => {
    const key = `${accountId}\0${messageId}`;
    if (messageSet.has(key)) return;
    messageSet.add(key);
    messages.push([accountId, messageId]);
  };

  for (const key of openConversations ?? []) {
    addConversation(key.accountId, key.conversationId);
  }

  const drafts = await tx.query("SELECT account_id, content_json FROM drafts");
  for (const row of drafts) {
    const accountId = String(row.account_id);
    const draftConvs = new Set<string>();
    const draftMsgs = new Set<string>();
    collectDraftReferences(row.content_json, draftConvs, draftMsgs);
    for (const conversationId of draftConvs) {
      addConversation(accountId, conversationId);
    }
    for (const messageId of draftMsgs) {
      addMessage(accountId, messageId);
    }
  }

  const statusPlaceholders = WAITING_OPERATION_STATUSES.map(() => "?").join(
    ", ",
  );
  const waitingProbe = await tx.query(
    `SELECT 1 FROM operations WHERE status IN (${statusPlaceholders}) LIMIT 1`,
    [...WAITING_OPERATION_STATUSES],
  );
  return {
    conversations,
    messages,
    hasWaitingOperations: waitingProbe.length > 0,
  };
}

function collectDraftReferences(
  contentJson: SqlValue,
  conversationIds: Set<string>,
  messageIds: Set<string>,
) {
  try {
    const parsed = JSON.parse(String(contentJson)) as {
      conversationId?: unknown;
      providerDraftId?: unknown;
      providerDraftMessageIds?: unknown;
    };
    if (typeof parsed.conversationId === "string" && parsed.conversationId) {
      conversationIds.add(parsed.conversationId);
    }
    if (typeof parsed.providerDraftId === "string" && parsed.providerDraftId) {
      messageIds.add(parsed.providerDraftId);
    }
    if (Array.isArray(parsed.providerDraftMessageIds)) {
      for (const id of parsed.providerDraftMessageIds) {
        if (typeof id === "string" && id) messageIds.add(id);
      }
    }
  } catch {
    // ignore malformed draft json
  }
}

function collectOperationPayloadReferences(
  payloadJson: SqlValue,
  conversationIds: Set<string>,
  messageIds: Set<string>,
) {
  try {
    const parsed = JSON.parse(String(payloadJson)) as {
      replyToMessageId?: unknown;
      replyToConversationId?: unknown;
    };
    if (
      typeof parsed.replyToMessageId === "string" &&
      parsed.replyToMessageId
    ) {
      messageIds.add(parsed.replyToMessageId);
    }
    if (
      typeof parsed.replyToConversationId === "string" &&
      parsed.replyToConversationId
    ) {
      conversationIds.add(parsed.replyToConversationId);
    }
  } catch {
    // ignore malformed operation payload json
  }
}

function clampBatchSize(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 1) {
    return EXPIRED_CONTENT_BATCH_SIZE;
  }
  return Math.floor(value);
}

function groupByAccount(
  rows: Array<Record<string, SqlValue>>,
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
