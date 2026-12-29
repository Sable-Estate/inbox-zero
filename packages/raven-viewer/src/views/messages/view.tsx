import { listPlace } from "../../list-place";

export const messages = listPlace({
  id: "messages",
  label: "messages",
  icon: "messages",
  tool: "viewer_messages",
  ravenPath: "/mail/chats",
  emptyKey: "noMessages",
});
