import iconv from "iconv-lite";
import { createScopedLogger } from "@/utils/logger";
import { createClientSource } from "@/utils/imap/client-source";
import type { ImapAccountSettings } from "@/utils/imap/connection";
import type { FakeMailServer } from "@/utils/imap/fake-mail-server";
import { ImapMailbox } from "@/utils/imap/mailbox";
import { ImapProvider } from "@/utils/imap/provider";
import { createMemoryStore } from "@/utils/imap/memory-store";
import type { ImapNetwork } from "@/utils/imap/network";

let counter = 0;

export function networkFor(server: FakeMailServer): ImapNetwork {
  return {
    resolve: async () => [{ address: "127.0.0.1", family: 4 }],
    allowPrivateAddresses: true,
    allowAnyPort: true,
    tlsCa: server.ca,
  };
}

export function settingsFor(
  server: FakeMailServer,
  overrides: Partial<ImapAccountSettings> = {},
): ImapAccountSettings {
  return {
    username: server.user,
    password: server.password,
    imap: { host: "localhost", port: server.imapPort, security: "tls" },
    smtp: { host: "localhost", port: server.smtpPort, security: "tls" },
    ...overrides,
  };
}

export function createTestMailbox(server: FakeMailServer) {
  counter += 1;
  const logger = createScopedLogger("imap-test");
  const store = createMemoryStore();
  const source = createClientSource({
    emailAccountId: `test-account-${counter}`,
    settings: settingsFor(server),
    network: networkFor(server),
    logger,
  });
  return {
    mailbox: new ImapMailbox({ source, store, logger }),
    store,
    source,
    logger,
  };
}

export function rawMessage(options: {
  subject: string;
  messageId: string;
  from?: string;
  to?: string;
  inReplyTo?: string;
  references?: string;
  body?: string;
  date?: string;
}) {
  return [
    `From: ${options.from ?? "Sender <sender@example.test>"}`,
    `To: ${options.to ?? "person@example.test"}`,
    `Subject: ${options.subject}`,
    `Message-ID: ${options.messageId}`,
    ...(options.inReplyTo ? [`In-Reply-To: ${options.inReplyTo}`] : []),
    ...(options.references ? [`References: ${options.references}`] : []),
    `Date: ${options.date ?? "Thu, 15 Jan 2026 10:00:00 +0000"}`,
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=UTF-8",
    "",
    options.body ?? "Hello there",
    "",
  ].join("\r\n");
}

export function gb18030Message(options: {
  subject: string;
  body: string;
  filename: string;
  messageId: string;
}) {
  const word = (text: string) =>
    `=?GB18030?B?${iconv.encode(text, "gb18030").toString("base64")}?=`;
  return Buffer.from(
    [
      "From: Sender <sender@example.test>",
      "To: person@example.test",
      `Subject: ${word(options.subject)}`,
      `Message-ID: ${options.messageId}`,
      "Date: Thu, 15 Jan 2026 10:00:00 +0000",
      "MIME-Version: 1.0",
      'Content-Type: multipart/mixed; boundary="BOUND"',
      "",
      "--BOUND",
      "Content-Type: text/plain; charset=GB18030",
      "Content-Transfer-Encoding: base64",
      "",
      iconv.encode(options.body, "gb18030").toString("base64"),
      "--BOUND",
      `Content-Type: application/octet-stream; name="${word(options.filename)}"`,
      `Content-Disposition: attachment; filename="${word(options.filename)}"`,
      "Content-Transfer-Encoding: base64",
      "",
      Buffer.from("attachment-bytes-1234567890").toString("base64"),
      "--BOUND--",
      "",
    ].join("\r\n"),
  );
}

export function createTestProvider(
  server: FakeMailServer,
  options: { ownerEmail?: string } = {},
) {
  const parts = createTestMailbox(server);
  const provider = new ImapProvider({
    mailbox: parts.mailbox,
    store: parts.store,
    settings: settingsFor(server),
    network: networkFor(server),
    logger: parts.logger,
    ownerEmail: options.ownerEmail ?? server.user,
  });
  return { provider, ...parts };
}
