import { NextResponse } from "next/server";
import { withError } from "@/utils/middleware";
import {
  getTeamsChatReadConfig,
  isChatReadEnabled,
} from "@/utils/messaging/chat-read/config";
import { handleTeamsChatNotification } from "@/utils/messaging/chat-read/webhooks";

export const maxDuration = 60;

/**
 * Graph change notifications for Teams chats.
 *
 * The handshake echoes the validation token only to a caller that presents our
 * own `clientState`, accepted from the query string or the request body. The
 * secret is never part of the registered notification URL, so it cannot reach
 * a request log.
 */
export const POST = withError(
  "chat-read/teams/notifications",
  async (request) => {
    const config = getTeamsChatReadConfig();
    if (!isChatReadEnabled() || !config) {
      return NextResponse.json(
        { error: "Chat read integration not configured" },
        { status: 503 },
      );
    }

    const json: unknown = await request.json().catch(() => null);
    const queryClientState =
      request.nextUrl.searchParams.get("clientState") ??
      readBodyClientState(json);

    const result = await handleTeamsChatNotification({
      json,
      clientStateSecret: config.notificationSecret,
      queryClientState,
      logger: request.logger,
    });

    if (result.contentType === "text/plain") {
      return new NextResponse(String(result.body ?? ""), {
        status: result.status,
        headers: { "Content-Type": "text/plain" },
      });
    }

    return NextResponse.json(result.body ?? {}, { status: result.status });
  },
);

function readBodyClientState(json: unknown): string | null {
  if (typeof json !== "object" || json === null) return null;
  const value = (json as { clientState?: unknown }).clientState;
  return typeof value === "string" ? value : null;
}
