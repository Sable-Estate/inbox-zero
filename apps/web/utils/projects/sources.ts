import "@/utils/engine/mail/register";
import { registeredFeedSources } from "@/utils/engine/feed";
import { CONTENT_SOURCES } from "@/utils/projects/content";
import type { EngineSource } from "@/utils/engine/types";

// Where "Add to project" is offered: the engine's index has the source and we
// may read the content (not Dropbox or Box, where we may read names only).
export function addableSources(): EngineSource[] {
  const registered = new Set(registeredFeedSources());
  return CONTENT_SOURCES.filter((source) => registered.has(source));
}
