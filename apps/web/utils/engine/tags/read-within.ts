import { readPlaceTags } from "@/utils/engine/tags/read";
import type { TagPlace } from "@/utils/engine/tags/place-types";

const LIST_WAIT_MS = 1000;

// For lists the server builds (Files, Messages): the tags are added when they
// come within a second; otherwise the list comes without, never later.
export async function readTagsWithin(
  userId: string,
  places: TagPlace[],
  waitMs = LIST_WAIT_MS,
) {
  if (places.length === 0) return null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), waitMs);
  });
  try {
    const read = readPlaceTags(userId, places).catch(() => null);
    return await Promise.race([read, late]);
  } finally {
    clearTimeout(timer);
  }
}
