import { NextResponse } from "next/server";
import { z } from "zod";
import { withAuth } from "@/utils/middleware";
import { tagPlaceSchema } from "@/utils/engine/tags/place-types";
import { readPlaceSuggestions } from "@/utils/engine/tags/suggestions";

export type GetEngineTagSuggestionsResponse = {
  suggestions: Awaited<ReturnType<typeof readPlaceSuggestions>>;
};

const querySchema = z.object({
  place: z
    .string()
    .transform((value, ctx) => {
      try {
        return JSON.parse(value);
      } catch {
        ctx.addIssue({ code: "custom", message: "invalid" });
        return z.NEVER;
      }
    })
    .pipe(tagPlaceSchema),
});

// Quiet: whatever goes wrong, there is simply nothing to suggest.
export const GET = withAuth("engine/tags/suggestions", async (request) => {
  const { place } = querySchema.parse(
    Object.fromEntries(new URL(request.url).searchParams),
  );
  const suggestions = await readPlaceSuggestions(
    request.auth.userId,
    place,
  ).catch(() => []);
  return NextResponse.json({
    suggestions,
  } satisfies GetEngineTagSuggestionsResponse);
});
