import { registerEngineFeed } from "@/utils/engine/feed";
import { gmailMailFeed } from "@/utils/engine/mail/mail-feed";

registerEngineFeed("gmail", gmailMailFeed);
