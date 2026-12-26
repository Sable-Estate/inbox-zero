import { NextResponse } from "next/server";
import { withAuth } from "@/utils/middleware";
import { loadVersions } from "@/utils/workflows/service";

export type GetWorkflowVersionsResponse = Awaited<
  ReturnType<typeof loadVersions>
>;

export const GET = withAuth(
  "user/workflows/[workflowId]/versions",
  async (request, { params }) => {
    const { workflowId } = await params;
    return NextResponse.json(
      await loadVersions(request.auth.userId, workflowId),
      { headers: { "Cache-Control": "private, no-store" } },
    );
  },
);
