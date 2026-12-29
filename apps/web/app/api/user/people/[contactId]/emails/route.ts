import { NextResponse } from "next/server";
import { z } from "zod";
import { withEmailAccount } from "@/utils/middleware";
import { peopleOutcome } from "@/utils/people/access";
import { readEmails } from "@/utils/people/activity";

export type GetEmailsResponse = Awaited<ReturnType<typeof getEmails>>;

export const GET = withEmailAccount(
  "user/people/emails",
  async (request, context) => {
    const { contactId } = await context.params;
    const cursor = z
      .string()
      .max(2000)
      .optional()
      .parse(new URL(request.url).searchParams.get("cursor") ?? undefined);
    return NextResponse.json(
      await getEmails(
        request.auth.userId,
        request.auth.emailAccountId,
        contactId,
        cursor,
      ),
    );
  },
);

function getEmails(
  userId: string,
  emailAccountId: string,
  contactId: string,
  cursor?: string,
) {
  return peopleOutcome(() =>
    readEmails(userId, emailAccountId, contactId, cursor),
  );
}
