import prisma from "@/utils/prisma";
import { searchEngine } from "@/utils/engine/search";
import { waitingItemsOfTag } from "@/utils/engine/tags/waiting-for-tag";

const MAX_CONVERSATIONS = 10_000;
const PAGE = 500;
const CONVERSATION_PREFIX = "conversation/";

// The conversations that carry a tag, per chat link of ours and by provider
// conversation id; `truncated` when there are more than the limit. Throws on
// any engine failure: the caller must never show an unfiltered list instead.
export async function taggedConversations(userId: string, tagId: string) {
  // Read first: a press that is sent meanwhile is then in the engine's answer.
  const waiting = await waitingItemsOfTag(userId, tagId);
  const found: { connectionId: string; providerConversationId: string }[] = [];
  let cursor: string | undefined;
  do {
    const page = await searchEngine(userId, {
      filters: { item_tags: [tagId], kinds: ["message"] },
      limit: PAGE,
      cursor,
    });
    for (const item of page.items)
      if (item.item_id.startsWith(CONVERSATION_PREFIX))
        found.push({
          connectionId: item.connection_id,
          providerConversationId: item.item_id.slice(
            CONVERSATION_PREFIX.length,
          ),
        });
    cursor = page.next_cursor ?? undefined;
  } while (cursor && found.length < MAX_CONVERSATIONS);

  // What waits to be sent counts, as in the chips.
  const accepted = found.filter(
    (f) =>
      !waiting.notOn.has(
        `${f.connectionId}|${CONVERSATION_PREFIX}${f.providerConversationId}`,
      ),
  );
  for (const w of waiting.on)
    if (w.ref.startsWith(CONVERSATION_PREFIX))
      accepted.push({
        connectionId: w.connectionId,
        providerConversationId: w.ref.slice(CONVERSATION_PREFIX.length),
      });

  const person = await prisma.enginePerson.findFirst({
    where: { userId, retiredAt: null },
    select: { id: true },
  });
  const connections = await prisma.engineConnection.findMany({
    where: {
      id: { in: [...new Set(accepted.map((f) => f.connectionId))] },
      personId: person?.id ?? "none",
      source: { in: ["slack", "teams"] },
    },
    select: { id: true, sourceRowId: true },
  });
  const chatLinkOf = new Map(connections.map((c) => [c.id, c.sourceRowId]));
  const byLink = new Map<string, string[]>();
  for (const f of accepted) {
    const link = chatLinkOf.get(f.connectionId);
    if (link)
      byLink.set(link, [...(byLink.get(link) ?? []), f.providerConversationId]);
  }
  return {
    conversations: [...byLink].map(
      ([chatConnectionId, providerConversationIds]) => ({
        chatConnectionId,
        providerConversationIds,
      }),
    ),
    truncated: !!cursor || found.length > MAX_CONVERSATIONS,
  };
}
