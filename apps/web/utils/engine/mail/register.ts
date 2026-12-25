import { registerEngineFeed } from "@/utils/engine/feed";
import { mailFeed } from "@/utils/engine/mail/mail-feed";

registerEngineFeed("gmail", mailFeed);
registerEngineFeed("microsoft_mail", mailFeed);
