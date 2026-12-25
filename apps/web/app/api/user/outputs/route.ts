import { NextResponse } from "next/server";
import { withEmailAccount } from "@/utils/middleware";
import { listSavedOutputs } from "@/utils/outputs/list-outputs";

export type GetOutputsResponse = Awaited<ReturnType<typeof listSavedOutputs>>;

export const GET = withEmailAccount("user/outputs", async (request) => {
  const { userId } = request.auth;
  const cursor = new URL(request.url).searchParams.get("cursor") ?? undefined;
  const result = await listSavedOutputs({ userId, cursor });
  return NextResponse.json(result);
});
