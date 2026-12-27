import { NextResponse } from "next/server";
import { readContactPart } from "@/utils/crm/part";
import { withAuth } from "@/utils/middleware";
import { readPerson } from "@/utils/people/person";
import { ProjectUnavailableError } from "@/utils/projects/access";

export type GetPersonSalesforceResponse = Awaited<ReturnType<typeof getPart>>;

export const GET = withAuth(
  "user/people/person/salesforce",
  async (request, context) => {
    const { contactId } = await context.params;
    return NextResponse.json(await getPart(request.auth.userId, contactId));
  },
);

async function getPart(userId: string, contactId: string) {
  // The person is read first, so a page that is not this person's own gets
  // nothing from Salesforce either.
  let addresses: string[];
  try {
    addresses = (await readPerson(userId, contactId)).addresses;
  } catch (error) {
    return error instanceof ProjectUnavailableError
      ? { status: "none" as const }
      : { status: "error" as const };
  }
  return readContactPart(userId, addresses);
}
