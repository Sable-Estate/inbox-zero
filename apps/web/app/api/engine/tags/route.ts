import { NextResponse } from "next/server";
import { withAuth } from "@/utils/middleware";
import { getTagMenu } from "@/utils/engine/tags/list";
import { engineErrorResponse } from "@/utils/engine/tags/http";

export type GetEngineTagsResponse = Awaited<ReturnType<typeof getTagMenu>>;

export const GET = withAuth("engine/tags", async (request) => {
  try {
    return NextResponse.json(await getTagMenu(request.auth.userId));
  } catch (error) {
    return engineErrorResponse(error);
  }
});
