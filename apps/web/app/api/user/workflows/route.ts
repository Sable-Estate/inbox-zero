import { NextResponse } from "next/server";
import { withAuth } from "@/utils/middleware";
import { loadWorkflows } from "@/utils/workflows/service";

export type GetWorkflowsResponse = Awaited<ReturnType<typeof loadWorkflows>>;

export const GET = withAuth("user/workflows", async (request) =>
  NextResponse.json(await loadWorkflows(request.auth.userId), {
    headers: { "Cache-Control": "private, no-store" },
  }),
);
