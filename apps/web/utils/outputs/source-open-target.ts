import type {
  SearchItem,
  SearchItemOpen,
} from "@/utils/search/search-everything";
import {
  searchItemOpenTarget,
  type SearchOpenTarget,
} from "@/utils/search/search-open";

export type SourceForOpen = {
  kind: "EMAIL" | "CHAT" | "FILE";
  emailAccountId: string | null;
  messageId: string | null;
  threadId: string | null;
  conversationId: string | null;
  fileId: string | null;
  link: string | null;
};

/** How a source opens, reusing the same logic search results use. */
export function savedOutputSourceOpenTarget(
  source: SourceForOpen,
  activeEmailAccountId: string,
): SearchOpenTarget | null {
  const open = toSearchItemOpen(source);
  if (!open) return null;
  return searchItemOpenTarget({ open } as SearchItem, activeEmailAccountId);
}

function toSearchItemOpen(source: SourceForOpen): SearchItemOpen | null {
  if (source.kind === "EMAIL") {
    if (!(source.emailAccountId && source.messageId && source.threadId))
      return null;
    return {
      kind: "email",
      emailAccountId: source.emailAccountId,
      messageId: source.messageId,
      threadId: source.threadId,
      locations: [
        {
          emailAccountId: source.emailAccountId,
          account: "",
          messageId: source.messageId,
          threadId: source.threadId,
        },
      ],
    };
  }
  if (source.kind === "CHAT") {
    if (!(source.emailAccountId && source.conversationId)) return null;
    return {
      kind: "chat",
      emailAccountId: source.emailAccountId,
      provider: "SLACK",
      conversationId: source.conversationId,
      messageId: "",
    };
  }
  if (!source.fileId) return null;
  return {
    kind: "file",
    emailAccountId: source.emailAccountId ?? "",
    fileId: source.fileId,
    source: "",
    url: source.link,
    folder: null,
  };
}
