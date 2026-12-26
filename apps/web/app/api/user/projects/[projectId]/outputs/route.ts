import { NextResponse } from "next/server";
import { withAuth } from "@/utils/middleware";
import { outcome } from "@/utils/projects/outcome";
import { listProjectOutputs } from "@/utils/projects/outputs";

export type GetProjectOutputsResponse = Awaited<ReturnType<typeof getOutputs>>;

export const GET = withAuth(
  "user/projects/outputs",
  async (request, context) => {
    const { projectId } = await context.params;
    return NextResponse.json(await getOutputs(request.auth.userId, projectId));
  },
);

function getOutputs(userId: string, projectId: string) {
  return outcome(() => listProjectOutputs(userId, projectId));
}
