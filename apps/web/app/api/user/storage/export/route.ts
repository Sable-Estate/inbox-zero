import { withEmailAccount } from "@/utils/middleware";
import {
  searchStorageFiles,
  storageFilesToCsv,
  storageSearchSchema,
} from "@/utils/storage-ledger/search";

const EXPORT_LIMIT = 200;
const EXPORT_MAX_PAGES = 50;

export const GET = withEmailAccount("user/storage/export", async (request) => {
  const { userId, emailAccountId } = request.auth;
  const params = new URL(request.url).searchParams;
  const {
    cursor: _ignored,
    scope: _scope,
    ...base
  } = Object.fromEntries(params);
  const allAccounts = params.get("scope") === "all";

  const files = [];
  let cursor: string | undefined;
  for (let page = 0; page < EXPORT_MAX_PAGES; page++) {
    const filters = storageSearchSchema.parse({
      ...base,
      limit: EXPORT_LIMIT,
      cursor,
    });
    const result = await searchStorageFiles({
      userId,
      ...(allAccounts ? {} : { emailAccountId }),
      filters,
    });
    files.push(...result.files);
    cursor = result.nextCursor;
    if (!cursor) break;
  }

  return new Response(storageFilesToCsv(files), {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": 'attachment; filename="storage-files.csv"',
    },
  });
});
