import { NextResponse } from "next/server";
import { withAuth } from "@/utils/middleware";
import { peopleOutcome, requestLimit } from "@/utils/people/access";
import { readContact, identitiesOf } from "@/utils/people/person";
import { projectsWithPerson } from "@/utils/people/projects";

export type GetPersonProjectsResponse = Awaited<
  ReturnType<typeof getPersonProjects>
>;

export const GET = withAuth(
  "user/people/projects",
  async (request, context) => {
    const { contactId } = await context.params;
    return NextResponse.json(
      await getPersonProjects(request.auth.userId, contactId),
    );
  },
);

function getPersonProjects(userId: string, contactId: string) {
  return peopleOutcome(async () => {
    const signal = requestLimit();
    const { subject, contact } = await readContact(userId, contactId, signal);
    return projectsWithPerson(userId, subject, identitiesOf(contact), signal);
  });
}
