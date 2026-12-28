import { afterEach, describe, expect, it, vi } from "vitest";
import {
  folderLogId,
  ImapConnectionError,
  ImapReadRefusedError,
} from "@/utils/imap/errors";
import {
  type FakeMailServer,
  startFakeMailServer,
} from "@/utils/imap/fake-mail-server";
import { encodeMessageId, ImapMessageNotFoundError } from "@/utils/imap/ids";
import {
  createTestMailbox,
  createTestProvider,
  rawMessage,
} from "@/utils/imap/test-helpers";

let server: FakeMailServer | undefined;
let closers: Array<{ close(): Promise<void> }> = [];

afterEach(async () => {
  await Promise.all(closers.map((c) => c.close()));
  closers = [];
  await server?.close();
  server = undefined;
});

async function setup(options: Parameters<typeof startFakeMailServer>[0] = {}) {
  server = await startFakeMailServer(options);
  const test = createTestMailbox(server);
  closers.push(test.source);
  return { server, ...test };
}

async function setupProvider(
  options: Parameters<typeof startFakeMailServer>[0] = {},
) {
  server = await startFakeMailServer(options);
  const test = createTestProvider(server);
  closers.push(test.source);
  return { server, ...test };
}

function idOf(s: FakeMailServer, folder: string, uid: number) {
  return encodeMessageId({
    folder,
    uidValidity: s.folders.get(folder)?.uidValidity ?? 0,
    uid,
  });
}

const attachment = [
  "From: Sender <sender@example.test>",
  "To: person@example.test",
  "Subject: With file",
  "Message-ID: <file@x>",
  "MIME-Version: 1.0",
  'Content-Type: multipart/mixed; boundary="B"',
  "",
  "--B",
  "Content-Type: text/plain",
  "",
  "body",
  "--B",
  "Content-Type: application/octet-stream",
  'Content-Disposition: attachment; filename="a.bin"',
  "Content-Transfer-Encoding: base64",
  "",
  Buffer.alloc(30_000, 7).toString("base64"),
  "--B--",
  "",
].join("\r\n");

async function readAll(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader();
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return size;
    size += value.length;
  }
}

describe("listing and searching a folder", () => {
  it("a refused search throws instead of finding nothing", async () => {
    const { server: s, mailbox } = await setup();
    s.addMessage("INBOX", rawMessage({ subject: "A", messageId: "<a@x>" }));
    s.addFault({ command: "SEARCH", action: "refuse", when: "always" });
    await expect(mailbox.listFolder("INBOX", { limit: 10 })).rejects.toThrow();
    await expect(
      mailbox.searchUids("INBOX", { deleted: false }),
    ).rejects.toThrow();
  });

  it("a folder that does not exist is still empty", async () => {
    const { mailbox } = await setup();
    await expect(
      mailbox.listFolder("Nowhere", { limit: 10 }),
    ).resolves.toMatchObject({ messages: [] });
    await expect(mailbox.searchUids("Nowhere", {})).resolves.toEqual([]);
  });

  it("an answer without folders throws and is not kept", async () => {
    const { server: s, mailbox } = await setup();
    s.addFault({ command: "LIST", action: "noFolders" });
    await expect(mailbox.listFolders(true)).rejects.toThrow();
    expect((await mailbox.listFolders()).map((f) => f.path)).toContain("INBOX");
  });
});

describe("a refused STATUS for folder counts", () => {
  it("is an unknown count, never a count of 0", async () => {
    const { server: s, mailbox } = await setup();
    s.addMessage("INBOX", rawMessage({ subject: "A", messageId: "<a@x>" }));
    s.addFault({ command: "STATUS", action: "refuse", folder: "INBOX" });
    const refused = await mailbox.folderCounts("INBOX");
    expect(refused.total).toBeUndefined();
    expect(refused.unread).toBeUndefined();
    s.addFault({ command: "STATUS", action: "drop", folder: "INBOX" });
    await expect(mailbox.folderCounts("INBOX")).rejects.toBeInstanceOf(
      ImapConnectionError,
    );
    await expect(mailbox.folderCounts("INBOX")).resolves.toEqual({
      total: 1,
      unread: 1,
    });
  });

  it("without UNSEEN keeps the total and leaves the unread count unknown", async () => {
    const { server: s, mailbox } = await setup();
    s.addMessage("INBOX", rawMessage({ subject: "A", messageId: "<a@x>" }));
    s.addFault({ command: "STATUS", action: "noUnseen", folder: "INBOX" });
    const counts = await mailbox.folderCounts("INBOX");
    expect(counts.total).toBe(1);
    expect(counts.unread).toBeUndefined();
  });

  it("keeps that folder with unknown counts, and the others with theirs", async () => {
    const { server: s, provider } = await setupProvider();
    s.addMessage("INBOX", rawMessage({ subject: "A", messageId: "<a@x>" }));
    s.addMessage("Sent", rawMessage({ subject: "B", messageId: "<b@x>" }), {
      flags: ["\\Seen"],
    });
    const refuseInbox = () =>
      s.addFault({ command: "STATUS", action: "refuse", folder: "INBOX" });

    refuseInbox();
    const folders = await provider.getFolders();
    const inbox = folders.find((f) => f.id === "INBOX");
    expect(inbox).toBeDefined();
    expect(inbox?.totalItemCount).toBeUndefined();
    expect(inbox?.unreadItemCount).toBeUndefined();
    expect(folders.find((f) => f.id === "Sent")).toMatchObject({
      totalItemCount: 1,
      unreadItemCount: 0,
    });

    refuseInbox();
    const counts = await provider.getFolderCounts();
    const inboxCount = counts.find((c) => c.id === "INBOX");
    expect(inboxCount).toBeDefined();
    expect(inboxCount?.total).toBeUndefined();
    expect(inboxCount?.unread).toBeUndefined();
    expect(counts.find((c) => c.id === "Sent")).toMatchObject({
      total: 1,
      unread: 0,
    });

    refuseInbox();
    const stats = await provider.getInboxStats();
    expect(stats.total).toBeUndefined();
    expect(stats.unread).toBeUndefined();
    // A count asked for as a number has none to give: no 0 stands in.
    refuseInbox();
    await expect(
      provider.countMessages({ folderId: "INBOX" }),
    ).rejects.toBeInstanceOf(ImapReadRefusedError);
    await expect(provider.getInboxStats()).resolves.toEqual({
      total: 1,
      unread: 1,
    });
  });

  it("a lost connection still fails the folder list", async () => {
    const { server: s, provider } = await setupProvider();
    s.addFault({ command: "STATUS", action: "drop", folder: "INBOX" });
    await expect(provider.getFolders()).rejects.toBeInstanceOf(
      ImapConnectionError,
    );
  });
});

describe("a connection dropped during the STATUS that opens a folder", () => {
  it("makes reading, the source and flag changes throw", async () => {
    const { server: s, mailbox } = await setup();
    s.addMessage("INBOX", rawMessage({ subject: "A", messageId: "<a@x>" }));
    const id = idOf(s, "INBOX", 1);

    s.addFault({ command: "STATUS", action: "drop", folder: "INBOX" });
    await expect(mailbox.readMessages([id])).rejects.toBeInstanceOf(
      ImapConnectionError,
    );
    s.addFault({ command: "STATUS", action: "drop", folder: "INBOX" });
    await expect(mailbox.getSource(id)).rejects.toBeInstanceOf(
      ImapConnectionError,
    );
    s.addFault({ command: "STATUS", action: "drop", folder: "INBOX" });
    await expect(
      mailbox.setFlags([id], { add: ["\\Seen"] }),
    ).rejects.toBeInstanceOf(ImapConnectionError);
    expect(s.folders.get("INBOX")?.messages[0]?.flags.has("\\Seen")).toBe(
      false,
    );
  });
});

describe("a refused or cut-off FETCH", () => {
  it("of the source is not 'not found'", async () => {
    const { server: s, mailbox } = await setup();
    s.addMessage("INBOX", rawMessage({ subject: "A", messageId: "<a@x>" }));
    s.addFault({ command: "FETCH", action: "refuse", folder: "INBOX" });
    const error = await mailbox.getSource(idOf(s, "INBOX", 1)).catch((e) => e);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(ImapMessageNotFoundError);
  });

  it("of an attachment is not 'not found'", async () => {
    const { server: s, mailbox } = await setup();
    s.addMessage("INBOX", attachment);
    s.addFault({ command: "FETCH", action: "refuse", folder: "INBOX" });
    const error = await mailbox
      .streamPart(idOf(s, "INBOX", 1), "2")
      .then(readAll)
      .catch((e) => e);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(ImapMessageNotFoundError);
  });

  it("cut off part way through an attachment errors", async () => {
    const { server: s, mailbox } = await setup();
    s.addMessage("INBOX", attachment);
    const id = idOf(s, "INBOX", 1);
    expect(await readAll(await mailbox.streamPart(id, "2"))).toBe(30_000);
    s.addFault({ command: "FETCH", action: "drop", folder: "INBOX" });
    await expect(
      mailbox.streamPart(id, "2").then(readAll),
    ).rejects.toBeInstanceOf(Error);
  });

  it("of a message the engine reads is a failure, not 'gone'", async () => {
    const { server: s, mailbox } = await setup();
    s.addMessage("INBOX", rawMessage({ subject: "A", messageId: "<a@x>" }));
    s.addFault({ command: "FETCH", action: "refuse", folder: "INBOX" });
    await expect(
      mailbox.readMessages([idOf(s, "INBOX", 1)]),
    ).rejects.toBeInstanceOf(Error);
  });
});

describe("searching mail", () => {
  it("a refused search throws", async () => {
    const { server: s, provider } = await setupProvider();
    s.addMessage("INBOX", rawMessage({ subject: "Plan", messageId: "<a@x>" }));
    s.addFault({ command: "SEARCH", action: "refuse" });
    await expect(provider.searchMessages({ query: "plan" })).rejects.toThrow();
  });

  it("a refused later page throws", async () => {
    const { server: s, provider } = await setupProvider();
    for (let i = 0; i < 3; i += 1)
      s.addMessage(
        "INBOX",
        rawMessage({ subject: `Plan ${i}`, messageId: `<p${i}@x>` }),
      );
    const first = await provider.searchMessages({
      query: "plan",
      maxResults: 2,
    });
    expect(first.nextPageToken).toBeDefined();
    s.addFault({ command: "SEARCH", action: "refuse" });
    await expect(
      provider.searchMessages({
        query: "plan",
        maxResults: 2,
        pageToken: first.nextPageToken,
      }),
    ).rejects.toThrow();
  });

  it.each([
    ["SELECT", { command: "SELECT", action: "refuse" }, true],
    ["FETCH", { command: "FETCH", action: "refuse" }, false],
  ] as const)("a refused %s with Chinese words throws", async (_name, fault, noUtf8Search) => {
    const { server: s, provider } = await setupProvider({
      switches: { noUtf8Search },
    });
    s.addMessage(
      "INBOX",
      rawMessage({
        subject: "=?UTF-8?B?5a2j5bqm5oql5ZGK?=",
        messageId: "<z@x>",
      }),
    );
    await provider.getInboxMessages(5);
    // Another folder is open, so the search has to SELECT the inbox again.
    await provider.getSentMessages(5);
    s.addFault({ ...fault, folder: "INBOX" });
    await expect(provider.searchMessages({ query: "季度" })).rejects.toThrow();
  });
});

describe("drafts with the lookup refused", () => {
  async function withDraft() {
    const test = await setupProvider();
    const draft = await test.provider.createDraft({
      to: "ann@example.test",
      subject: "Plan",
      messageHtml: "<p>body</p>",
    });
    const refuse = () =>
      test.server.addFault({
        command: "SEARCH",
        action: "refuse",
        folder: "Drafts",
      });
    return { ...test, draft, refuse };
  }

  it("reading, changing, deleting and sending throw and leave the draft", async () => {
    const { server: s, provider, draft, refuse } = await withDraft();
    refuse();
    await expect(provider.getDraft(draft.id)).rejects.toThrow();
    refuse();
    await expect(
      provider.updateDraft(draft.id, { messageHtml: "<p>new</p>" }),
    ).rejects.toThrow();
    refuse();
    await expect(provider.deleteDraft(draft.id)).rejects.toThrow();
    refuse();
    await expect(provider.sendDraft(draft.id)).rejects.toThrow();
    expect(s.deliveries).toHaveLength(0);
    const drafts = s.folders.get("Drafts")?.messages ?? [];
    expect(drafts).toHaveLength(1);
    expect(drafts[0]?.source.toString()).toContain("body");
    expect((await provider.getDraft(draft.id))?.textHtml).toContain("body");
  });

  it.each([
    ["SEARCH", { command: "SEARCH", action: "refuse", when: { nth: 2 } }],
    ["FETCH", { command: "FETCH", action: "refuse", when: { nth: 2 } }],
  ] as const)("a lookup refused (%s) only after the rewrite still adds and removes the file", async (_name, fault) => {
    const { server: s, provider, draft } = await withDraft();
    const file = {
      filename: "plan.txt",
      mimeType: "text/plain",
      content: Buffer.from("the plan"),
    };
    s.addFault({ ...fault, folder: "Drafts" });
    await provider.addDraftAttachment(draft.id, file);
    const stored = () =>
      (s.folders.get("Drafts")?.messages ?? []).filter(
        (m) => !m.flags.has("\\Deleted"),
      );
    expect(stored()).toHaveLength(1);
    expect(
      stored()[0]
        ?.source.toString()
        .match(/plan\.txt/g)?.length,
    ).toBe(2);

    const current = await provider.getDraftAttachments(draft.id);
    const fileId = current?.attachments[0]?.id ?? "";
    s.addFault({ ...fault, folder: "Drafts" });
    await provider.removeDraftAttachment(draft.id, fileId);
    expect(stored()).toHaveLength(1);
    expect(stored()[0]?.source.toString()).not.toContain("plan.txt");
  });
});

describe("after a send", () => {
  it.each([
    ["SEARCH", { command: "SEARCH", action: "refuse", folder: "Sent" }],
    ["SELECT", { command: "SELECT", action: "refuse", folder: "Sent" }],
  ] as const)("a refused lookup (%s) still sends once and files a copy", async (_name, fault) => {
    const { server: s, provider } = await setupProvider();
    s.addFault(fault);
    await provider.sendEmail({
      to: "ann@example.test",
      subject: "Hi",
      messageText: "Hello",
    });
    expect(s.deliveries).toHaveLength(1);
    expect(s.folders.get("Sent")?.messages).toHaveLength(1);
  });
});

describe("without UIDPLUS", () => {
  it("a draft is made when only the lookup afterwards is refused", async () => {
    const { server: s, provider } = await setupProvider({
      switches: { noUidPlus: true },
    });
    s.addFault({ command: "SELECT", action: "refuse", folder: "Drafts" });
    const draft = await provider.createDraft({
      to: "ann@example.test",
      subject: "Plan",
      messageHtml: "<p>body</p>",
    });
    expect(draft.id).toBeTruthy();
    expect(s.folders.get("Drafts")?.messages).toHaveLength(1);
  });

  it("archiving works when only the lookup afterwards is refused", async () => {
    const { server: s, provider } = await setupProvider({
      switches: { noUidPlus: true },
    });
    s.addMessage("INBOX", rawMessage({ subject: "A", messageId: "<a@x>" }));
    const [message] = await provider.getInboxMessages(5);
    if (!message) throw new Error("missing");
    s.addFault({ command: "SELECT", action: "refuse", folder: "Archive" });
    await provider.archiveMessage(message.id);
    expect(s.folders.get("Archive")?.messages).toHaveLength(1);
    expect(s.folders.get("INBOX")?.messages).toHaveLength(0);
  });
});

describe("warnings of the mailbox", () => {
  it("name the error by its code and the folder by its id, never by its name", async () => {
    const {
      server: s,
      mailbox,
      logger,
    } = await setup({
      switches: { noUidPlus: true },
    });
    s.addFault({ command: "SEARCH", action: "refuse", folder: "INBOX" });
    s.addFault({ command: "STATUS", action: "refuse", folder: "Sent" });
    const warn = vi.spyOn(logger, "warn");

    await expect(
      mailbox.append(
        "INBOX",
        Buffer.from(rawMessage({ subject: "A", messageId: "<a@x>" })),
        [],
        "<a@x>",
      ),
    ).resolves.toBeNull();
    await mailbox.folderCounts("Sent");

    expect(warn.mock.calls).toEqual([
      [
        "Could not find a stored message",
        { error: "read_refused", folder: folderLogId("INBOX") },
      ],
      [
        "The mail server refused a folder's counts",
        { error: "read_refused", folder: folderLogId("Sent") },
      ],
    ]);
  });
});
