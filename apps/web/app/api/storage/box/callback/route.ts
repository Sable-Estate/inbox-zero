import { withError } from "@/utils/middleware";
import { handleStorageCallback } from "@/utils/storage/handle-storage-callback";

export const GET = withError("storage/box/callback", async (request) =>
  handleStorageCallback(request, "box", request.logger),
);
