import { NextResponse } from "next/server";
import { engineSubjectOfUser } from "@/utils/engine/contacts";
import { withAuth } from "@/utils/middleware";

export type GetPeopleEnabledResponse = { enabled: boolean };

// Engine on and the person known to it. Asks nothing of the engine.
export const GET = withAuth("user/people/enabled", async (request) => {
  const subject = await engineSubjectOfUser(request.auth.userId);
  return NextResponse.json({
    enabled: Boolean(subject),
  } satisfies GetPeopleEnabledResponse);
});
