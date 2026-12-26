import { NextResponse } from "next/server";
import { withAuth } from "@/utils/middleware";
import { loadLastRuns } from "@/utils/workflows/service";

export type GetWorkflowLastRunsResponse = Awaited<
  ReturnType<typeof loadLastRuns>
>;

const MAX_IDS = 5;

export const GET = withAuth("user/workflows/last-runs", async (request) => {
  const ids = (new URL(request.url).searchParams.get("ids") ?? "")
    .split(",")
    .filter(Boolean)
    .slice(0, MAX_IDS);
  return NextResponse.json(await loadLastRuns(request.auth.userId, ids), {
    headers: { "Cache-Control": "private, no-store" },
  });
});
