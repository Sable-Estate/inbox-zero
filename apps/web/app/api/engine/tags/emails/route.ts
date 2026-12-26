import { NextResponse } from "next/server";
import { z } from "zod";
import { withAuth } from "@/utils/middleware";
import { taggedEmailIds } from "@/utils/engine/tags/tagged-emails";
import { engineErrorResponse } from "@/utils/engine/tags/http";

export type GetTaggedEmailsResponse = Awaited<
  ReturnType<typeof taggedEmailIds>
>;

const querySchema = z.object({ tagId: z.string().min(1).max(128) });

export const GET = withAuth("engine/tags/emails", async (request) => {
  const { tagId } = querySchema.parse(
    Object.fromEntries(new URL(request.url).searchParams),
  );
  try {
    return NextResponse.json(await taggedEmailIds(request.auth.userId, tagId));
  } catch (error) {
    return engineErrorResponse(error);
  }
});
