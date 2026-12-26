import { Prisma } from "@/generated/prisma/client";
import type { EngineSource } from "@/utils/engine/types";
import { TEAM_SPACE_ACCESS_SQL } from "@/utils/storage-ledger/space-access";

export const FILE_SOURCES = [
  "google_drive",
  "onedrive",
  "raven_drive",
  "dropbox",
  "box",
] as const satisfies readonly EngineSource[];

export function fileConnectionKey(source: EngineSource, sourceRowId: string) {
  if (source === "raven_drive") {
    return `raven:${sourceRowId}`;
  }
  if (source === "dropbox" || source === "box") {
    return `storage:${sourceRowId}`;
  }
  return sourceRowId;
}

export function fileDifferencesQuery(
  connectionId: string,
  connectionKey: string,
) {
  return differencesQuery(
    connectionId,
    Prisma.sql`
      SELECT f."fileId" AS item_id,
        jsonb_strip_nulls(jsonb_build_object(
          'item_id', f."fileId",
          'kind', 'file',
          'title', f.name,
          'mime', f."mimeType",
          'size', f."sizeBytes"::float8,
          'container', CASE WHEN f."folderPath" IS NULL THEN NULL
            ELSE jsonb_build_object('folder',
              CASE WHEN f."spaceId" IS NOT NULL
                THEN coalesce(f."spaceName", 'Shared Drive') || f."folderPath"
                ELSE f."folderPath" END) END,
          'dates', jsonb_strip_nulls(jsonb_build_object(
            'created_at', ${dateSql(Prisma.raw('f."providerCreatedAt"'))},
            'updated_at', ${dateSql(Prisma.raw('f."providerModifiedAt"'))}
          )),
          'people', CASE WHEN f."ownerEmail" IS NULL THEN NULL
            ELSE jsonb_build_array(jsonb_build_object(
              'address', lower(f."ownerEmail"), 'role', 'owner'
            )) END
        )) AS payload,
        true AS keep
      FROM "StorageFile" f
      WHERE f."connectionKey" = ${connectionKey} AND f."deletedAt" IS NULL
        AND ${TEAM_SPACE_ACCESS_SQL}
    `,
  );
}

export function differencesQuery(connectionId: string, liveRows: Prisma.Sql) {
  return Prisma.sql`
    WITH live AS (${liveRows}), upserts AS (
      SELECT l.item_id, l.payload, md5(l.payload::text) AS mark,
        s.version AS previous_version, false AS is_delete
      FROM live l
      LEFT JOIN "EngineMailItem" s
        ON s."connectionId" = ${connectionId} AND s."messageId" = l.item_id
      WHERE l.keep AND (s."messageId" IS NULL OR s.version IS NULL
        OR s.mark IS DISTINCT FROM md5(l.payload::text))
    ), deletes AS (
      SELECT s."messageId" AS item_id, NULL::jsonb AS payload,
        NULL::text AS mark, s.version AS previous_version, true AS is_delete
      FROM "EngineMailItem" s
      LEFT JOIN live l ON l.item_id = s."messageId"
      WHERE s."connectionId" = ${connectionId}
        AND s.version IS NOT NULL AND l.item_id IS NULL
    )
    SELECT item_id, payload, mark, previous_version, is_delete
    FROM (SELECT * FROM upserts UNION ALL SELECT * FROM deletes) differences
    ORDER BY is_delete DESC,
      CASE WHEN item_id LIKE 'conversation/%' THEN 0 ELSE 1 END,
      item_id
    LIMIT 500`;
}

export function dateSql(column: Prisma.Sql) {
  return Prisma.sql`to_char(timezone('UTC', ${column}), 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
}
