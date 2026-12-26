import { NextResponse } from "next/server";
import { withAuth } from "@/utils/middleware";
import { getConnectedEmailAccounts } from "@/utils/email/connected-accounts";
import { loadWaitingThreads } from "@/utils/today/waiting";
import {
  NOT_YOUR_MAILBOX,
  pickRequestedAccount,
} from "@/utils/today/own-account";
import { isValidTimeZone } from "@/utils/today/meetings";
import { getSwitchedOnReplyRules } from "@/utils/today/rules";

export type GetTodayWaitingResponse = NonNullable<
  Awaited<ReturnType<typeof getData>>
>;

export const GET = withAuth("user/today/waiting", async (request) => {
  const data = await getData(request);
  if (!data) return NextResponse.json(NOT_YOUR_MAILBOX, { status: 404 });
  return NextResponse.json(data);
});

async function getData(request: {
  url: string;
  auth: { userId: string };
  logger: Parameters<typeof loadWaitingThreads>[0]["logger"];
}) {
  const accounts = await getConnectedEmailAccounts({
    userId: request.auth.userId,
    includeInAllAccounts: true,
  });
  const picked = pickRequestedAccount(
    accounts,
    new URL(request.url).searchParams.get("emailAccountId"),
  );
  if (!picked.ok) return null;
  const requestedZone = new URL(request.url).searchParams.get("timeZone");
  const [waiting, rules] = await Promise.all([
    loadWaitingThreads({
      accounts: picked.accounts,
      mailboxCount: accounts.length,
      now: new Date(),
      timeZone: isValidTimeZone(requestedZone) ? requestedZone : "UTC",
      logger: request.logger,
    }),
    getSwitchedOnReplyRules(picked.accounts.map((account) => account.id)),
  ]);
  return { ...waiting, rules };
}
