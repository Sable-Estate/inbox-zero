import { NextResponse } from "next/server";
import { withAuth } from "@/utils/middleware";
import { loadRuns } from "@/utils/workflows/service";

export type GetWorkflowRunsResponse = Awaited<ReturnType<typeof loadRuns>>;

export const GET = withAuth(
  "user/workflows/[workflowId]/runs",
  async (request, { params }) => {
    const { workflowId } = await params;
    const before = new URL(request.url).searchParams.get("before") ?? undefined;
    return NextResponse.json(
      await loadRuns(request.auth.userId, workflowId, before),
      { headers: { "Cache-Control": "private, no-store" } },
    );
  },
);
