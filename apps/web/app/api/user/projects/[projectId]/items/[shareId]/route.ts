import { NextResponse } from "next/server";
import { withAuth } from "@/utils/middleware";
import { readItemDetail } from "@/utils/projects/item";
import { outcome } from "@/utils/projects/outcome";

export type GetProjectItemResponse = Awaited<ReturnType<typeof getItem>>;

export const GET = withAuth("user/projects/item", async (request, context) => {
  const { projectId, shareId } = await context.params;
  return NextResponse.json(
    await getItem(request.auth.userId, projectId, shareId),
  );
});

function getItem(userId: string, projectId: string, shareId: string) {
  return outcome(() => readItemDetail(userId, projectId, shareId));
}
