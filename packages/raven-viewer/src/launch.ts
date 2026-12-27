import type { ViewerPlace } from "./contract";
import type { ToolInput, ToolResult } from "./host";

export type Launch = {
  place: ViewerPlace;
  query: string;
  itemId: string | null;
  accountId: string | null;
};

const PLACES = new Set<string>([
  "today",
  "emails",
  "files",
  "messages",
  "projects",
]);

const PLACE_OF_TOOL: Record<string, ViewerPlace> = {
  open_mail: "emails",
  list_threads: "emails",
  search_inbox: "emails",
  read_thread: "emails",
  list_drafts: "emails",
  search_everything: "emails",
  list_drive_files: "files",
  search_storage_files: "files",
  list_drive_spaces: "files",
  search_chats: "messages",
};

/** Decides what the viewer shows first from the result that started it. */
export function launchFrom(
  result: ToolResult,
  input: ToolInput | undefined,
  toolName?: string,
): Launch {
  const data = result.structuredContent ?? {};
  const args = input?.arguments ?? {};
  const text = (value: unknown) =>
    typeof value === "string" && value.trim() ? value.trim() : "";

  if (typeof data.place === "string" && PLACES.has(data.place)) {
    return {
      place: data.place as ViewerPlace,
      query: text(data.query),
      itemId: text(data.itemId) || text(data.threadId) || null,
      accountId: text(data.emailAccountId) || null,
    };
  }

  const place =
    (toolName ? PLACE_OF_TOOL[toolName] : undefined) ?? placeFromShape(data);
  return {
    place,
    query: text(args.query) || text(args.text) || text(args.q),
    itemId: text(args.threadId) || null,
    accountId: text(args.emailAccountId) || null,
  };
}

function placeFromShape(data: Record<string, unknown>): ViewerPlace {
  if (Array.isArray(data.threads)) return "emails";
  if (Array.isArray(data.files)) return "files";
  if (Array.isArray(data.spaces)) return "files";
  if (Array.isArray(data.items) && Array.isArray(data.sources)) return "emails";
  if (Array.isArray(data.items)) return "files";
  return "today";
}
