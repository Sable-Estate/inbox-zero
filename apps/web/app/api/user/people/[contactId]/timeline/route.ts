import { NextResponse } from "next/server";
import { z } from "zod";
import { withEmailAccount } from "@/utils/middleware";
import { peopleOutcome } from "@/utils/people/access";
import { readEverything } from "@/utils/people/activity";

export type GetTimelineResponse = Awaited<ReturnType<typeof getTimeline>>;

export const GET = withEmailAccount(
  "user/people/timeline",
  async (request, context) => {
    const { contactId } = await context.params;
    const cursor = z
      .string()
      .max(2000)
      .optional()
      .parse(new URL(request.url).searchParams.get("cursor") ?? undefined);
    return NextResponse.json(
      await getTimeline(
        request.auth.userId,
        request.auth.emailAccountId,
        contactId,
        cursor,
      ),
    );
  },
);

function getTimeline(
  userId: string,
  emailAccountId: string,
  contactId: string,
  cursor?: string,
) {
  return peopleOutcome(() =>
    readEverything(userId, emailAccountId, contactId, cursor),
  );
}
