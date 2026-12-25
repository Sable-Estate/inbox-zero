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
  const params = new URL(request.url).searchParams;
  const filters = storageSearchSchema.parse(Object.fromEntries(params));
  // scope=all lists every mailbox the user owns; the DB where still pins userId.
  const allAccounts = params.get("scope") === "all";
  const result = await searchStorageFiles({
    userId,
    ...(allAccounts ? {} : { emailAccountId }),
    filters,
    withSources: true,
    withSenders: true,
  });
  return NextResponse.json(result);
});
