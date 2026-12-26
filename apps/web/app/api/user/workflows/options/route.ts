import { NextResponse } from "next/server";
import { withAuth } from "@/utils/middleware";
import { getWorkflowOptions } from "@/utils/workflows/people";

export type GetWorkflowOptionsResponse = Awaited<
  ReturnType<typeof getWorkflowOptions>
>;

export const GET = withAuth("user/workflows/options", async (request) => {
  const emailAccountId =
    new URL(request.url).searchParams.get("emailAccountId") ?? undefined;
  return NextResponse.json(
    await getWorkflowOptions(request.auth.userId, emailAccountId),
    { headers: { "Cache-Control": "private, no-store" } },
  );
});
