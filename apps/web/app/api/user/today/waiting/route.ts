import { NextResponse } from "next/server";
import { withAuth } from "@/utils/middleware";
import { getConnectedEmailAccounts } from "@/utils/email/connected-accounts";
import { loadWaitingThreads } from "@/utils/today/waiting";
import { getSwitchedOnReplyRules } from "@/utils/today/rules";

export type GetTodayWaitingResponse = Awaited<ReturnType<typeof getData>>;

export const GET = withAuth("user/today/waiting", async (request) =>
  NextResponse.json(await getData(request)),
);

async function getData(request: {
  auth: { userId: string };
  logger: Parameters<typeof loadWaitingThreads>[0]["logger"];
}) {
  const accounts = await getConnectedEmailAccounts({
    userId: request.auth.userId,
    includeInAllAccounts: true,
  });
  const [waiting, rules] = await Promise.all([
    loadWaitingThreads({
      accounts,
      now: new Date(),
      logger: request.logger,
    }),
    getSwitchedOnReplyRules(accounts.map((account) => account.id)),
  ]);
  return { ...waiting, rules };
}
