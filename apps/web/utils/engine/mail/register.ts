import { registerEngineFeed } from "@/utils/engine/feed";
import { gmailMailFeed } from "@/utils/engine/mail/mail-feed";

import "@/utils/engine/store-feeds/register";

registerEngineFeed("gmail", gmailMailFeed);
