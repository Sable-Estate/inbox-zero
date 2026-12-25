import { withError } from "@/utils/middleware";
import { handleStorageCallback } from "@/utils/storage/handle-storage-callback";

export const GET = withError("storage/dropbox/callback", async (request) =>
  handleStorageCallback(request, "dropbox", request.logger),
);
