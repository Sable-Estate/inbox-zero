import { withError } from "@/utils/middleware";
import { handleChatReadSlackCallback } from "@/utils/messaging/chat-read/handle-callback";

export const GET = withError("chat-read/slack/callback", async (request) =>
  handleChatReadSlackCallback(request, request.logger),
);
