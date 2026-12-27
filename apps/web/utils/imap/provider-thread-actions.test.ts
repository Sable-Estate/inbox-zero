import { afterEach, describe, expect, it } from "vitest";
import { GmailLabel } from "@/utils/gmail/label";
import {
  type FakeMailServer,
  startFakeMailServer,
} from "@/utils/imap/fake-mail-server";
import { createTestProvider, rawMessage } from "@/utils/imap/test-helpers";

let server: FakeMailServer | undefined;
let closers: Array<{ close(): Promise<void> }> = [];

afterEach(async () => {
  await Promise.all(closers.map((c) => c.close()));
  closers = [];
  await server?.close();
  server = undefined;
});

// A received message in `from`, with a sent reply and a draft in the same thread.
async function threadIn(from: string) {
  server = await startFakeMailServer();
  const test = createTestProvider(server);
  closers.push(test.source);
  server.addMessage(from, rawMessage({ subject: "Plan", messageId: "<a@x>" }));
  server.addMessage(
    "Sent",
    rawMessage({
      subject: "Re: Plan",
      messageId: "<r@x>",
      inReplyTo: "<a@x>",
      references: "<a@x>",
      from: "person@example.test",
      to: "sender@example.test",
    }),
  );
  server.addMessage(
    "Drafts",
    rawMessage({
      subject: "Re: Plan",
      messageId: "<d@x>",
      inReplyTo: "<a@x>",
      references: "<a@x>",
    }),
    { flags: ["\\Draft"] },
  );
  for (const folder of [from, "Sent", "Drafts"]) {
    await test.mailbox.listFolder(folder, { limit: 10, format: "metadata" });
  }
  const row = [...test.store.rows.values()].find((r) => r.folder === from);
  if (!row) throw new Error("not indexed");
  const count = (folder: string) =>
    server?.folders.get(folder)?.messages.length ?? -1;
  return { ...test, threadId: row.threadId, count, server };
}

describe("thread actions move only the copies in the source folder", () => {
  it("unarchiveThread", async () => {
    const t = await threadIn("Archive");
    await t.provider.unarchiveThread(t.threadId, "person@example.test");
    expect(t.count("INBOX")).toBe(1);
    expect(t.count("Archive")).toBe(0);
    expect(t.count("Sent")).toBe(1);
    expect(t.count("Drafts")).toBe(1);
  });

  it("untrashThread", async () => {
    const t = await threadIn("Trash");
    await t.provider.untrashThread(t.threadId);
    expect(t.count("INBOX")).toBe(1);
    expect(t.count("Trash")).toBe(0);
    expect(t.count("Sent")).toBe(1);
    expect(t.count("Drafts")).toBe(1);
  });

  it("markNotSpam", async () => {
    const t = await threadIn("Junk");
    await t.provider.markNotSpam(t.threadId);
    expect(t.count("INBOX")).toBe(1);
    expect(t.count("Junk")).toBe(0);
    expect(t.count("Sent")).toBe(1);
    expect(t.count("Drafts")).toBe(1);
  });

  it("moveThreadToFolder", async () => {
    const t = await threadIn("INBOX");
    await t.provider.moveThreadToFolder(
      t.threadId,
      "person@example.test",
      "Projects",
    );
    expect(t.count("Projects")).toBe(1);
    expect(t.count("INBOX")).toBe(0);
    expect(t.count("Sent")).toBe(1);
    expect(t.count("Drafts")).toBe(1);
  });

  it("removeThreadLabels with the inbox label", async () => {
    const t = await threadIn("INBOX");
    await t.provider.removeThreadLabels(t.threadId, [GmailLabel.INBOX]);
    expect(t.count("Archive")).toBe(1);
    expect(t.count("INBOX")).toBe(0);
    expect(t.count("Sent")).toBe(1);
    expect(t.count("Drafts")).toBe(1);
  });
});

describe("a server without MOVE and UIDPLUS", () => {
  it("shows a moved mail once, in its new folder, with its label", async () => {
    server = await startFakeMailServer({
      switches: { noMove: true, noUidPlus: true },
    });
    const test = createTestProvider(server);
    closers.push(test.source);
    server.addMessage(
      "INBOX",
      rawMessage({ subject: "Plan", messageId: "<a@x>" }),
    );
    const [message] = await test.provider.getInboxMessages(10);
    if (!message) throw new Error("no message");
    const label = await test.provider.createLabel("Clients");
    await test.provider.labelMessage({
      messageId: message.id,
      labelId: label.id,
      labelName: label.name,
    });

    await test.provider.archiveMessage(message.id);

    expect(await test.provider.getInboxMessages(10)).toEqual([]);
    const archived = await test.mailbox.listFolder("Archive", {
      limit: 10,
      format: "metadata",
    });
    expect(archived.messages).toHaveLength(1);
    expect(archived.messages[0]?.labelIds).toContain(label.id);
    expect(test.store.rows.size).toBe(1);
    const row = [...test.store.rows.values()][0];
    expect(row?.folder).toBe("Archive");
    const search = await test.provider.getMessagesWithPagination({
      query: "Plan",
      folderId: "Archive",
      maxResults: 10,
    });
    expect(search.messages).toHaveLength(1);
  });
});
