import { NextResponse } from "next/server";
import { readProjectPart } from "@/utils/crm/part";
import { withAuth } from "@/utils/middleware";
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
    const project = await readProject(userId, projectId);
    addresses = project.correspondents.map((c) => c.address);
  } catch {
    return { status: "none" as const };
  }
  return readProjectPart(userId, addresses);
}
