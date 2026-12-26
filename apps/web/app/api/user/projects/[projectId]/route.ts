import { NextResponse } from "next/server";
import { withAuth } from "@/utils/middleware";
import { outcome } from "@/utils/projects/outcome";
import { readProject } from "@/utils/projects/read";

export type GetProjectResponse = Awaited<ReturnType<typeof getProject>>;

export const GET = withAuth(
  "user/projects/project",
  async (request, context) => {
    const { projectId } = await context.params;
    return NextResponse.json(await getProject(request.auth.userId, projectId));
  },
);

function getProject(userId: string, projectId: string) {
  return outcome(() => readProject(userId, projectId));
}
