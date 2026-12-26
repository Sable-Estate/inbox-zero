import { NextResponse } from "next/server";
import { withAuth } from "@/utils/middleware";
import { listColleagues } from "@/utils/projects/actions";
import { outcome } from "@/utils/projects/outcome";

export type GetProjectColleaguesResponse = Awaited<
  ReturnType<typeof getColleagues>
>;

export const GET = withAuth(
  "user/projects/colleagues",
  async (request, context) => {
    const { projectId } = await context.params;
    return NextResponse.json(
      await getColleagues(request.auth.userId, projectId),
    );
  },
);

function getColleagues(userId: string, projectId: string) {
  return outcome(() => listColleagues(userId, projectId));
}
