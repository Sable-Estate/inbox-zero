import { NextResponse } from "next/server";
import { withAuth } from "@/utils/middleware";
import { getConnectedEmailAccounts } from "@/utils/email/connected-accounts";
import {
  NOT_YOUR_MAILBOX,
  pickRequestedAccount,
} from "@/utils/today/own-account";
import {
  isValidTimeZone,
  loadMeetings,
  parseMeetingWindow,
} from "@/utils/today/meetings";

export type GetTodayMeetingsResponse = Awaited<ReturnType<typeof loadMeetings>>;

export const GET = withAuth("user/today/meetings", async (request) => {
  const { searchParams } = new URL(request.url);
  const window = parseMeetingWindow(
    searchParams.get("start"),
    searchParams.get("end"),
  );
  if (!window.ok) {
    return NextResponse.json(
      { error: "start and end are required, at most 8 days apart" },
      { status: 400 },
    );
  }
  const zone = searchParams.get("timeZone");
  const accounts = await getConnectedEmailAccounts({
    userId: request.auth.userId,
    includeInAllAccounts: true,
  });
  const picked = pickRequestedAccount(
    accounts,
    searchParams.get("emailAccountId"),
  );
  if (!picked.ok) {
    return NextResponse.json(NOT_YOUR_MAILBOX, { status: 404 });
  }
  const result = await loadMeetings({
    accounts: picked.accounts,
    timeMin: window.timeMin,
    timeMax: window.timeMax,
    timeZone: isValidTimeZone(zone) ? zone : "UTC",
    logger: request.logger,
  });
  return NextResponse.json(result);
});
