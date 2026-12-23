import { ChatInbox } from "./ChatInbox";

export default async function ChatInboxPage(props: {
  params: Promise<{ emailAccountId: string }>;
}) {
  const { emailAccountId } = await props.params;
  return <ChatInbox emailAccountId={emailAccountId} />;
}
