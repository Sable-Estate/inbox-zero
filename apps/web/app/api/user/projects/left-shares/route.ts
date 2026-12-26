import { NextResponse } from "next/server";
import { withAuth } from "@/utils/middleware";
import { listLeftShares } from "@/utils/projects/actions";
import { outcome } from "@/utils/projects/outcome";

export type GetLeftSharesResponse = Awaited<ReturnType<typeof getLeftShares>>;

export const GET = withAuth("user/projects/left-shares", async (request) =>
  NextResponse.json(await getLeftShares(request.auth.userId)),
);

function getLeftShares(userId: string) {
  return outcome(() => listLeftShares(userId));
}
