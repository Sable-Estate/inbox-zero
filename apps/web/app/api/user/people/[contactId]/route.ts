import { NextResponse } from "next/server";
import { withAuth } from "@/utils/middleware";
import { peopleOutcome } from "@/utils/people/access";
import { readPerson } from "@/utils/people/person";

export type GetPersonResponse = Awaited<ReturnType<typeof getPerson>>;

export const GET = withAuth("user/people/person", async (request, context) => {
  const { contactId } = await context.params;
  return NextResponse.json(await getPerson(request.auth.userId, contactId));
});

function getPerson(userId: string, contactId: string) {
  return peopleOutcome(() => readPerson(userId, contactId));
}
