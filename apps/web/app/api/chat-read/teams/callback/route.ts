import { withError } from "@/utils/middleware";
import { handleChatReadTeamsCallback } from "@/utils/messaging/chat-read/handle-callback";

export const GET = withError("chat-read/teams/callback", async (request) =>
  handleChatReadTeamsCallback(request, request.logger),
);
