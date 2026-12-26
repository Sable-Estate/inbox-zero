import { NextResponse } from "next/server";
import { env } from "@/env";
import { withAuth } from "@/utils/middleware";
import { getConnectedEmailAccounts } from "@/utils/email/connected-accounts";
import { loadUnansweredChats } from "@/utils/today/messages";

export type GetTodayMessagesResponse = Awaited<
  ReturnType<typeof loadUnansweredChats>
>;

export const GET = withAuth("user/today/messages", async (request) => {
  if (env.NEXT_PUBLIC_CHAT_READ_ENABLED !== true) {
    return NextResponse.json({
      rows: [],
      total: 0,
      failedAccountIds: [],
    } satisfies GetTodayMessagesResponse);
  }
  const accounts = await getConnectedEmailAccounts({
    userId: request.auth.userId,
    includeInAllAccounts: true,
  });
  const result = await loadUnansweredChats({
    accounts,
    logger: request.logger,
  });
  return NextResponse.json(result);
});
