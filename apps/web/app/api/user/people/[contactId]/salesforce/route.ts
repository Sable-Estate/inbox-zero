import { NextResponse } from "next/server";
import { readContactPart } from "@/utils/crm/part";
import { withAuth } from "@/utils/middleware";
import { readPerson } from "@/utils/people/person";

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
  } catch {
    return { status: "none" as const };
  }
  return readContactPart(userId, addresses);
}
