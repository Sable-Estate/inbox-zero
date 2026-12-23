import { NextResponse } from "next/server";
import { withEmailAccount } from "@/utils/middleware";
import {
  searchStorageFiles,
  storageSearchSchema,
} from "@/utils/storage-ledger/search";

export type GetStorageFilesResponse = Awaited<
  ReturnType<typeof searchStorageFiles>
>;

export const GET = withEmailAccount("user/storage/files", async (request) => {
  const { userId, emailAccountId } = request.auth;
  const filters = storageSearchSchema.parse(
    Object.fromEntries(new URL(request.url).searchParams),
  );
  const result = await searchStorageFiles({ userId, emailAccountId, filters });
  return NextResponse.json(result);
});
