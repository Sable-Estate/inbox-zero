import { registerEngineFeed } from "@/utils/engine/feed";
import { mailFeed } from "@/utils/engine/mail/mail-feed";

import "@/utils/engine/store-feeds/register";

registerEngineFeed("gmail", mailFeed);
registerEngineFeed("microsoft_mail", mailFeed);
registerEngineFeed("imap_mail", mailFeed);
