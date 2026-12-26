import { NextResponse } from "next/server";
import { withAuth } from "@/utils/middleware";
import { peopleOutcome } from "@/utils/people/access";
import { readOpenItems } from "@/utils/people/open-items";

export type GetOpenItemsResponse = Awaited<ReturnType<typeof getOpenItems>>;

export const GET = withAuth(
  "user/people/open-items",
  async (request, context) => {
    const { contactId } = await context.params;
    return NextResponse.json(
      await getOpenItems(request.auth.userId, contactId),
    );
  },
);

function getOpenItems(userId: string, contactId: string) {
  return peopleOutcome(() => readOpenItems(userId, contactId));
}
