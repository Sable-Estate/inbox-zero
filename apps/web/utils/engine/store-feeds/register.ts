import { registerEngineFeed } from "@/utils/engine/feed";
import { gmailMailFeed } from "@/utils/engine/mail/mail-feed";
import { CHAT_SOURCES } from "@/utils/engine/store-feeds/chats";
import { FILE_SOURCES } from "@/utils/engine/store-feeds/files";

for (const source of [...FILE_SOURCES, ...CHAT_SOURCES]) {
  registerEngineFeed(source, gmailMailFeed);
}
