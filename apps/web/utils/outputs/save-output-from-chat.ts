import { SafeError } from "@/utils/error";
import prisma from "@/utils/prisma";
import { extractOutputFromChatMessages } from "./extract-output-from-chat";
import { saveOutput } from "./save-output";

/**
 * The Save button's only input is the chat message id — everything else is
 * read back from the chat itself, scoped to the mailbox the request came in
 * on, so another person's or another mailbox's message id saves nothing.
 */
export async function saveOutputFromChatMessage({
  userId,
  emailAccountId,
  messageId,
}: {
  userId: string;
  emailAccountId: string;
  messageId: string;
}): Promise<{ id: string }> {
  const message = await prisma.chatMessage.findFirst({
    where: { id: messageId, chat: { emailAccountId, deletedAt: null } },
    select: { id: true, chatId: true, createdAt: true },
  });
  if (!message) throw new SafeError("This reply can't be found.");

  const chatMessages = await prisma.chatMessage.findMany({
    where: { chatId: message.chatId },
    orderBy: { createdAt: "asc" },
    select: { id: true, role: true, parts: true },
  });

  const extracted = extractOutputFromChatMessages({
    messages: chatMessages,
    messageId,
    emailAccountId,
  });
  if (!extracted) throw new SafeError("This reply can't be saved.");

  const output = await saveOutput({
    userId,
    requestKey: messageId,
    title: extracted.title,
    text: extracted.text,
    appName: null,
    madeAt: message.createdAt,
    sources: extracted.sources,
  });

  return output;
}
