import { registerEngineFeed } from "@/utils/engine/feed";
import { gmailMailFeed } from "@/utils/engine/mail/mail-feed";
import { FILE_SOURCES } from "@/utils/engine/store-feeds/files";

for (const source of FILE_SOURCES) registerEngineFeed(source, gmailMailFeed);
