import { unstable_serialize } from "swr/infinite";
import type { GetOutputsResponse } from "@/app/api/user/outputs/route";

export function getOutputsPageKey(
  index: number,
  previousPage: GetOutputsResponse | null,
) {
  if (index === 0) return "/api/user/outputs";
  if (!previousPage?.nextCursor) return null;
  return `/api/user/outputs?cursor=${encodeURIComponent(previousPage.nextCursor)}`;
}

/** The key that refreshes the whole list through a scoped `mutate`. */
export const OUTPUTS_LIST_KEY = unstable_serialize(getOutputsPageKey);
