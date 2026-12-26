import { NextResponse } from "next/server";
import { z } from "zod";
import { withAuth } from "@/utils/middleware";
import { readPlaceTags } from "@/utils/engine/tags/read";
import { tagPlaceSchema } from "@/utils/engine/tags/place-types";
import { engineErrorResponse } from "@/utils/engine/tags/http";

export type GetEngineTagReadResponse = Awaited<
  ReturnType<typeof readPlaceTags>
>;

const querySchema = z.object({
  places: z
    .string()
    .transform((value, ctx) => {
      try {
        return JSON.parse(value);
      } catch {
        ctx.addIssue({ code: "custom", message: "invalid" });
        return z.NEVER;
      }
    })
    .pipe(z.array(tagPlaceSchema).min(1).max(100)),
});

export const GET = withAuth("engine/tags/read", async (request) => {
  const { places } = querySchema.parse(
    Object.fromEntries(new URL(request.url).searchParams),
  );
  try {
    return NextResponse.json(await readPlaceTags(request.auth.userId, places));
  } catch (error) {
    return engineErrorResponse(error);
  }
});
