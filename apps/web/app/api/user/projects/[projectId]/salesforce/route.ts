import { NextResponse } from "next/server";
import { readProjectPart } from "@/utils/crm/part";
import { withAuth } from "@/utils/middleware";
import prisma from "@/utils/prisma";
import { ProjectUnavailableError } from "@/utils/projects/access";
import { readProject } from "@/utils/projects/read";

export type GetProjectSalesforceResponse = Awaited<ReturnType<typeof getPart>>;

export const GET = withAuth(
  "user/projects/project/salesforce",
  async (request, context) => {
    const { projectId } = await context.params;
    return NextResponse.json(await getPart(request.auth.userId, projectId));
  },
);

async function getPart(userId: string, projectId: string) {
  let addresses: string[];
  try {
    const project = await readProject(userId, projectId, {
      correspondentsNewestFirst: true,
    });
    addresses = project.correspondents.map((c) => c.address);
  } catch (error) {
    // Not this person's project is "nothing"; a failure to read it is not.
    return error instanceof ProjectUnavailableError
      ? { status: "none" as const }
      : { status: "error" as const };
  }
  const mailboxes = await prisma.emailAccount.findMany({
    where: { userId },
    select: { email: true },
  });
  const ownDomains = mailboxes.flatMap((m) => m.email.split("@").slice(1));
  return readProjectPart(userId, addresses, ownDomains);
}
