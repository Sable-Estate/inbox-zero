import prisma from "@/utils/prisma";
import {
  ensureEngineConnection,
  type EngineLink,
} from "@/utils/engine/identity";
import { batchRows } from "@/utils/engine/outbox";
import type { RunClock } from "@/utils/engine/run-clock";
import type { EngineItem, EngineSource } from "@/utils/engine/types";
import { chatDifferencesQuery } from "@/utils/engine/store-feeds/chats";
import {
  fileConnectionKey,
  fileDifferencesQuery,
} from "@/utils/engine/store-feeds/files";

const MAX_STEPS = 10;
const WAITING_BATCHES_LIMIT = 20;

type Difference = {
  item_id: string;
  payload: Omit<EngineItem, "version" | "op"> | null;
  mark: string | null;
  previous_version: bigint | null;
  is_delete: boolean;
};

export async function runStoreFeed(
  source: EngineSource,
  sourceRowId: string,
  clock: RunClock,
) {
  const link = await ensureEngineConnection({
    source,
    sourceRowId,
    now: clock.now(),
  });
  if (!link) return { steps: 0 };

  let steps = 0;
  for (; steps < MAX_STEPS && !clock.expired(); steps++) {
    if (!(await compareStep(link, sourceRowId, clock))) break;
  }
  return { steps };
}

async function compareStep(
  link: EngineLink,
  sourceRowId: string,
  clock: RunClock,
) {
  const waiting = await prisma.engineOutbox.count({
    where: {
      connectionId: link.connectionId,
      kind: "batch",
      parkedCode: null,
    },
  });
  if (waiting >= WAITING_BATCHES_LIMIT) return false;

  return await prisma.$transaction(async (tx) => {
    const locked = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM "EngineConnection"
      WHERE id = ${link.connectionId}
        AND "retiredAt" IS NULL AND NOT "signedOut"
      FOR NO KEY UPDATE SKIP LOCKED`;
    if (locked.length === 0) return false;

    const isChat = link.source === "slack" || link.source === "teams";
    const differences = await tx.$queryRaw<Difference[]>(
      isChat
        ? chatDifferencesQuery(link.connectionId, sourceRowId)
        : fileDifferencesQuery(
            link.connectionId,
            fileConnectionKey(link.source, sourceRowId),
          ),
    );
    if (differences.length === 0) return false;

    const now = clock.now();
    const version = now.getTime();
    const compared = differences.map((row) => {
      const next = Math.max(version, Number(row.previous_version ?? 0) + 1);
      const item: EngineItem = row.is_delete
        ? {
            item_id: row.item_id,
            kind: isChat ? "message" : "file",
            version: next,
            op: "delete",
          }
        : {
            ...row.payload!,
            version: next,
            op: "upsert",
          };
      return { row, item };
    });
    await tx.engineOutbox.createMany({
      data: batchRows(
        link,
        compared.map(({ item }) => item),
        now,
      ),
    });

    const upserts = compared.filter(({ row }) => !row.is_delete);
    if (upserts.length > 0) {
      const rows = upserts.map(({ row, item }) => ({
        message_id: row.item_id,
        version: item.version,
        mark: row.mark,
      }));
      await tx.$executeRaw`
        INSERT INTO "EngineMailItem"
          ("connectionId", "messageId", version, mark, files, due)
        SELECT ${link.connectionId}, value.message_id, value.version::bigint,
          value.mark, 0, 0
        FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb)
          AS value(message_id text, version numeric, mark text)
        ON CONFLICT ("connectionId", "messageId") DO UPDATE
        SET version = EXCLUDED.version, mark = EXCLUDED.mark, files = 0, due = 0`;
    }
    const deleted = differences
      .filter((row) => row.is_delete)
      .map((row) => row.item_id);
    if (deleted.length > 0) {
      await tx.engineMailItem.deleteMany({
        where: { connectionId: link.connectionId, messageId: { in: deleted } },
      });
    }
    return true;
  });
}
