import { NextResponse } from "next/server";
import { withEmailAccount } from "@/utils/middleware";
import {
  searchStorageFiles,
  storageSearchSchema,
} from "@/utils/storage-ledger/search";
import { readPlaceTags } from "@/utils/engine/tags/read";
import { readTagsWithin } from "@/utils/engine/tags/read-within";
import { placeKey } from "@/utils/engine/tags/place-types";
import { engineErrorResponse } from "@/utils/engine/tags/http";

export type GetStorageFilesResponse = Awaited<ReturnType<typeof getFiles>>;

export const GET = withEmailAccount("user/storage/files", async (request) => {
  const { userId, emailAccountId } = request.auth;
  const params = new URL(request.url).searchParams;
  const filters = storageSearchSchema.parse(Object.fromEntries(params));
  // scope=all lists every mailbox the user owns; the DB where still pins userId.
  const allAccounts = params.get("scope") === "all";
  try {
    return NextResponse.json(
      await getFiles({ userId, emailAccountId, allAccounts, filters }),
    );
  } catch (error) {
    // A tag that cannot be filtered by is an error, never an unfiltered list.
    if (filters.tag) return engineErrorResponse(error);
    throw error;
  }
});

async function getFiles({
  userId,
  emailAccountId,
  allAccounts,
  filters,
}: {
  userId: string;
  emailAccountId: string;
  allAccounts: boolean;
  filters: Parameters<typeof searchStorageFiles>[0]["filters"];
}) {
  const result = await searchStorageFiles({
    userId,
    ...(allAccounts ? {} : { emailAccountId }),
    filters,
    withSources: true,
    withSenders: true,
  });
  const filePlaces = result.files.map((f) => ({
    kind: "file" as const,
    fileId: f.id,
  }));
  // Late or failing: what waits to be sent still shows, and the rows keep their
  // Tags button (it depends on our own data, not on the engine).
  const read =
    (await readTagsWithin(userId, filePlaces)) ??
    (await readPlaceTags(userId, filePlaces, { offline: true }));
  return {
    ...result,
    files: result.files.map((f) => {
      const key = placeKey({ kind: "file", fileId: f.id });
      return {
        ...f,
        // Absent when the engine is off or did not answer in time.
        tags: read?.enabled ? (read.tags[key] ?? []) : undefined,
        tagsStale: read?.enabled ? read.stale : undefined,
        tagsWaiting: read?.enabled ? read.waiting[key] : undefined,
        tagsAvailable: read?.enabled ? !read.unavailable.includes(key) : false,
      };
    }),
  };
}
