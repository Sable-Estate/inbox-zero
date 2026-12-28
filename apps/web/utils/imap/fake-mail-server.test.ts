import { afterEach, describe, expect, it } from "vitest";
import { ImapFlow } from "imapflow";
import {
  type FakeMailServer,
  startFakeMailServer,
} from "@/utils/imap/fake-mail-server";

let server: FakeMailServer | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
});

const raw = (subject: string, body = "hello") =>
  `From: a@example.test\r\nTo: person@example.test\r\nSubject: ${subject}\r\nMessage-ID: <${subject}@example.test>\r\n\r\n${body}\r\n`;

describe("fake mail server", () => {
  it("lets imapflow list, open, fetch and search", async () => {
    server = await startFakeMailServer();
    server.addMessage("INBOX", raw("one"));
    server.addMessage("INBOX", raw("two"), { flags: ["\\Seen"] });
    const client = new ImapFlow({
      host: server.host,
      port: server.imapPort,
      secure: true,
      auth: { user: server.user, pass: server.password },
      tls: { ca: server.ca, servername: "localhost" },
      logger: false,
    });
    await client.connect();
    const folders = await client.list();
    expect(folders.map((f) => f.path)).toContain("Sent");
    const lock = await client.getMailboxLock("INBOX");
    try {
      const found = await client.search({ seen: false }, { uid: true });
      expect(found).toEqual([1]);
      const message = await client.fetchOne(
        "1",
        { uid: true, flags: true, source: true, bodyStructure: true },
        { uid: true },
      );
      expect((message ? message.source : undefined)?.toString()).toContain(
        "Subject: one",
      );
    } finally {
      lock.release();
    }
    await client.logout();
  });
});
