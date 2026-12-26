import { NextResponse } from "next/server";
import { withAuth } from "@/utils/middleware";
import { loadWorkflow } from "@/utils/workflows/service";

export type GetWorkflowResponse = Awaited<ReturnType<typeof loadWorkflow>>;

export const GET = withAuth(
  "user/workflows/[workflowId]",
  async (request, { params }) => {
    const { workflowId } = await params;
    const emailAccountId =
      new URL(request.url).searchParams.get("emailAccountId") ?? undefined;
    return NextResponse.json(
      await loadWorkflow(request.auth.userId, workflowId, emailAccountId),
      { headers: { "Cache-Control": "private, no-store" } },
    );
  },
);
