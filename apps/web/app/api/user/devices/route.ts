import { NextResponse } from "next/server";
import { withAuth } from "@/utils/middleware";
import { getDevicesOverview } from "@/utils/devices/overview";

export type DevicesResponse = Awaited<ReturnType<typeof getDevicesOverview>>;

export const GET = withAuth("user/devices", async (request) => {
  const overview = await getDevicesOverview({
    userId: request.auth.userId,
    currentSessionId: request.auth.sessionId ?? null,
    emailOtp: Boolean(request.auth.emailOtp),
  });

  return NextResponse.json(overview);
});
