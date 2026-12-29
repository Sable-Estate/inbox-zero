export type SavedOutputSourceKind = "EMAIL" | "CHAT" | "FILE";

export type ResolvedOutputSource = {
  kind: SavedOutputSourceKind;
  emailAccountId: string | null;
  messageId: string | null;
  threadId: string | null;
  conversationId: string | null;
  fileId: string | null;
  title: string | null;
  link: string | null;
};
