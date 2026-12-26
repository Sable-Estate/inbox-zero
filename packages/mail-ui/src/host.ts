import type { MessageKey } from "@inboxzero/mail-core/identities";

export type MailUiHost = {
  productName: string;
  openSettings(): void;
  loadAttachment?: (
    input: MessageKey & { attachmentId: string },
  ) => Promise<Blob>;
  openAccount?(accountId: string): void;
  compose?: () => void;
};
