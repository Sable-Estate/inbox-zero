import { NextResponse } from "next/server";
import { z } from "zod";
import { withEmailAccount } from "@/utils/middleware";
import { peopleOutcome } from "@/utils/people/access";
import { readFiles } from "@/utils/people/activity";

export type GetFilesResponse = Awaited<ReturnType<typeof getFiles>>;

export const GET = withEmailAccount(
  "user/people/files",
  async (request, context) => {
    const { contactId } = await context.params;
    const cursor = z
      .string()
      .max(2000)
      .optional()
      .parse(new URL(request.url).searchParams.get("cursor") ?? undefined);
    return NextResponse.json(
      await getFiles(
        request.auth.userId,
        request.auth.emailAccountId,
        contactId,
        cursor,
      ),
    );
  },
);

function getFiles(
  userId: string,
  emailAccountId: string,
  contactId: string,
  cursor?: string,
) {
  return peopleOutcome(() =>
    readFiles(userId, emailAccountId, contactId, cursor),
  );
}
