import { Prisma } from "@/generated/prisma/client";
import type { EngineSource } from "@/utils/engine/types";
import { dateSql, differencesQuery } from "@/utils/engine/store-feeds/files";

export const CHAT_SOURCES = [
  "slack",
  "teams",
] as const satisfies readonly EngineSource[];

export function chatDifferencesQuery(
  connectionId: string,
  chatConnectionId: string,
) {
  return differencesQuery(
    connectionId,
    Prisma.sql`
      SELECT m."providerMessageId" AS item_id,
        jsonb_strip_nulls(jsonb_build_object(
          'item_id', m."providerMessageId",
          'kind', 'message',
          'title', nullif(concat_ws(' · ', m."senderName", conversation_name.name), ''),
          'dates', jsonb_build_object('sent_at', ${dateSql(Prisma.raw('m."sentAt"'))}),
          'people', CASE WHEN m."senderId" IS NULL THEN NULL
            ELSE jsonb_build_array(jsonb_strip_nulls(jsonb_build_object(
              'handle', m."senderId", 'name', m."senderName", 'role', 'from'
            ))) END,
          'container', jsonb_strip_nulls(jsonb_build_object(
            'channel', c."providerConversationId", 'thread', m."threadId"
          )),
          'links', CASE WHEN m."threadId" IS NULL THEN NULL
            ELSE jsonb_build_object('provider_thread_id', m."threadId") END
        )) AS payload,
        true AS keep
      FROM "ChatReadMessage" m
      JOIN "ChatReadConversation" c ON c.id = m."conversationId"
      CROSS JOIN LATERAL (
        SELECT coalesce(c.name, fallback.names) AS name
        FROM (SELECT 1) present
        LEFT JOIN LATERAL (
          SELECT string_agg(name, ' · ' ORDER BY sender_id, name) AS names
          FROM (
            SELECT DISTINCT m2."senderId" AS sender_id, m2."senderName" AS name
            FROM "ChatReadMessage" m2
            JOIN "ChatReadConnection" cc ON cc.id = m2."connectionId"
            WHERE m2."conversationId" = c.id
              AND c.name IS NULL
              AND m2."senderName" IS NOT NULL
              AND m2."senderId" IS NOT NULL
              AND m2."senderId" IS DISTINCT FROM cc."providerUserId"
            ORDER BY sender_id, name
            LIMIT 5
          ) senders
        ) fallback ON c.name IS NULL
      ) conversation_name
      WHERE m."connectionId" = ${chatConnectionId}

      UNION ALL

      SELECT 'conversation/' || c."providerConversationId" AS item_id,
        jsonb_strip_nulls(jsonb_build_object(
          'item_id', 'conversation/' || c."providerConversationId",
          'kind', 'message',
          'title', coalesce(c.name, fallback.names),
          'container', jsonb_build_object('channel', c."providerConversationId")
        )) AS payload,
        (coalesce(c.name, fallback.names) IS NOT NULL
          OR s."messageId" IS NULL OR s.due > 0) AS keep
      FROM "ChatReadConversation" c
      LEFT JOIN LATERAL (
        SELECT string_agg(name, ' · ' ORDER BY sender_id, name) AS names
        FROM (
          SELECT DISTINCT m2."senderId" AS sender_id, m2."senderName" AS name
          FROM "ChatReadMessage" m2
          JOIN "ChatReadConnection" cc ON cc.id = m2."connectionId"
          WHERE m2."conversationId" = c.id
            AND c.name IS NULL
            AND m2."senderName" IS NOT NULL
            AND m2."senderId" IS NOT NULL
            AND m2."senderId" IS DISTINCT FROM cc."providerUserId"
          ORDER BY sender_id, name
          LIMIT 5
        ) senders
      ) fallback ON c.name IS NULL
      LEFT JOIN "EngineMailItem" s
        ON s."connectionId" = ${connectionId}
        AND s."messageId" = 'conversation/' || c."providerConversationId"
      WHERE c."connectionId" = ${chatConnectionId}
    `,
  );
}
