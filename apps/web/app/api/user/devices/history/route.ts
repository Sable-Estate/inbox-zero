import { NextResponse } from "next/server";
import { withAuth } from "@/utils/middleware";
import { getSignInHistory } from "@/utils/devices/history";

export type DevicesHistoryResponse = Awaited<
  ReturnType<typeof getSignInHistory>
>;

export const GET = withAuth("user/devices/history", async (request) => {
  const cursor = request.nextUrl.searchParams.get("cursor");

  return NextResponse.json(
    await getSignInHistory({ userId: request.auth.userId, cursor }),
  );
});
