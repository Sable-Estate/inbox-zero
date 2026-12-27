import { afterEach, describe, expect, it } from "vitest";
import {
  decodeMessageId,
  encodeMessageId,
  ImapMessageNotFoundError,
} from "@/utils/imap/ids";
import {
  type FakeMailServer,
  startFakeMailServer,
} from "@/utils/imap/fake-mail-server";
import {
  createTestMailbox,
  gb18030Message,
  rawMessage,
} from "@/utils/imap/test-helpers";

let server: FakeMailServer | undefined;
let sources: Array<{ close(): Promise<void> }> = [];

afterEach(async () => {
  await Promise.all(sources.map((s) => s.close()));
  sources = [];
  await server?.close();
  server = undefined;
});

async function setup(options: Parameters<typeof startFakeMailServer>[0] = {}) {
  server = await startFakeMailServer(options);
  const test = createTestMailbox(server);
  sources.push(test.source);
  return { server, ...test };
}

describe("reading", () => {
  it("finds the standard folders by special-use marks", async () => {
    const { mailbox } = await setup();
    const folders = await mailbox.listFolders();
    const roles = Object.fromEntries(
      folders.filter((f) => f.role).map((f) => [f.role, f.path]),
    );
    expect(roles).toEqual({
      inbox: "INBOX",
      sent: "Sent",
      drafts: "Drafts",
      trash: "Trash",
      junk: "Junk",
      archive: "Archive",
    });
  });

  it("finds them by Chinese names when the server has no special-use marks", async () => {
    const { mailbox } = await setup({
      switches: { noSpecialUse: true },
      folders: [
        { name: "INBOX" },
        { name: "已发送" },
        { name: "草稿箱" },
        { name: "已删除邮件" },
        { name: "垃圾邮件" },
        { name: "归档" },
        { name: "项目/客户" },
      ],
    });
    const folders = await mailbox.listFolders();
    expect(folders.find((f) => f.role === "sent")?.path).toBe("已发送");
    expect(folders.find((f) => f.role === "trash")?.path).toBe("已删除邮件");
    expect(folders.find((f) => f.path === "项目/客户")?.role).toBeNull();
  });

  it("reads a GB18030 subject, body and attachment name, and streams the attachment", async () => {
    const { server: s, mailbox } = await setup();
    s.addMessage(
      "INBOX",
      gb18030Message({
        subject: "季度报告：你好",
        body: "这是正文，请查收",
        filename: "报告.txt",
        messageId: "<gb@example.test>",
      }),
    );
    const page = await mailbox.listFolder("INBOX", {
      limit: 10,
      format: "full",
    });
    const [message] = page.messages;
    expect(message?.subject).toBe("季度报告：你好");
    expect(message?.textPlain?.trim()).toBe("这是正文，请查收");
    expect(message?.attachments?.[0]?.filename).toBe("报告.txt");

    const stream = await mailbox.streamPart(
      message?.id ?? "",
      message?.attachments?.[0]?.attachmentId ?? "",
    );
    const chunks: Uint8Array[] = [];
    const reader = stream.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
    }
    expect(Buffer.concat(chunks).toString()).toBe(
      "attachment-bytes-1234567890",
    );
  });

  it("keeps ids stable and never opens a different message after UIDVALIDITY changes", async () => {
    const { server: s, mailbox } = await setup();
    s.addMessage(
      "INBOX",
      rawMessage({ subject: "First", messageId: "<one@x>" }),
    );
    const first = (await mailbox.listFolder("INBOX", { limit: 5 })).messages[0];
    const again = (await mailbox.listFolder("INBOX", { limit: 5 })).messages[0];
    expect(again?.id).toBe(first?.id);

    s.changeUidValidity("INBOX");
    s.addMessage(
      "INBOX",
      rawMessage({ subject: "Other", messageId: "<two@x>" }),
    );
    await expect(mailbox.readMessage(first?.id ?? "")).rejects.toBeInstanceOf(
      ImapMessageNotFoundError,
    );
    const fresh = (await mailbox.listFolder("INBOX", { limit: 5 })).messages;
    expect(fresh.map((m) => m.subject)).toEqual(["Other"]);
    expect(fresh[0]?.id).not.toBe(first?.id);
    expect(decodeMessageId(fresh[0]?.id ?? "")?.uid).toBe(1);
  });

  it("threads by headers across Inbox and Sent, never by subject alone", async () => {
    const { server: s, mailbox } = await setup();
    s.addMessage("INBOX", rawMessage({ subject: "Plan", messageId: "<a@x>" }));
    s.addMessage(
      "Sent",
      rawMessage({
        subject: "Re: Plan",
        messageId: "<b@x>",
        inReplyTo: "<a@x>",
        references: "<a@x>",
        date: "Thu, 15 Jan 2026 11:00:00 +0000",
      }),
    );
    s.addMessage("INBOX", rawMessage({ subject: "Plan", messageId: "<c@x>" }));
    const inbox = (await mailbox.listFolder("INBOX", { limit: 10 })).messages;
    const sent = (await mailbox.listFolder("Sent", { limit: 10 })).messages;
    const a = inbox.find((m) => m.headers["message-id"] === "<a@x>");
    const c = inbox.find((m) => m.headers["message-id"] === "<c@x>");
    expect(sent[0]?.threadId).toBe(a?.threadId);
    expect(c?.threadId).not.toBe(a?.threadId);
  });

  it("lists a folder the person made, named with Chinese letters", async () => {
    const { server: s, mailbox } = await setup({
      folders: [{ name: "INBOX" }, { name: "工作" }],
    });
    s.addMessage("工作", rawMessage({ subject: "x", messageId: "<w@x>" }));
    const folders = await mailbox.listFolders();
    expect(folders.map((f) => f.path)).toContain("工作");
    const page = await mailbox.listFolder("工作", { limit: 5 });
    expect(page.messages).toHaveLength(1);
  });
});

describe("changing messages", () => {
  async function twoInInbox(
    options: Parameters<typeof startFakeMailServer>[0] = {},
  ) {
    const ctx = await setup(options);
    const mine = ctx.server.addMessage(
      "INBOX",
      rawMessage({ subject: "Move me", messageId: "<m@x>" }),
    );
    const other = ctx.server.addMessage(
      "INBOX",
      rawMessage({ subject: "Marked", messageId: "<o@x>" }),
      {
        flags: ["\\Deleted"],
      },
    );
    const id = encodeMessageId({
      folder: "INBOX",
      uidValidity: ctx.server.folders.get("INBOX")?.uidValidity ?? 0,
      uid: mine.uid,
    });
    return { ...ctx, id, mine, other };
  }

  it.each<[string, NonNullable<Parameters<typeof startFakeMailServer>[0]>]>([
    ["with MOVE", {}],
    ["by COPY and UID EXPUNGE", { switches: { noMove: true } }],
    [
      "by COPY only when the server has no UIDPLUS",
      { switches: { noMove: true, noUidPlus: true } },
    ],
  ])("moving one message leaves another \\Deleted message in place %s", async (_name, options) => {
    const { server: s, mailbox, id, other } = await twoInInbox(options);
    const moved = await mailbox.moveMessages([id], "Archive");
    expect(moved.size).toBe(1);
    const inbox = s.folders.get("INBOX")?.messages ?? [];
    expect(inbox.some((m) => m.uid === other.uid)).toBe(true);
    expect(s.folders.get("Archive")?.messages).toHaveLength(1);
    expect(s.commands).not.toContain("EXPUNGE");
    if (!options.switches?.noMove) expect(s.commands).toContain("UID MOVE");
  });

  it("sets and clears read and starred on the server", async () => {
    const { server: s, mailbox, id, mine } = await twoInInbox();
    await mailbox.setFlags([id], { add: ["\\Seen", "\\Flagged"] });
    expect(
      [
        ...(s.folders.get("INBOX")?.messages.find((m) => m.uid === mine.uid)
          ?.flags ?? []),
      ].sort(),
    ).toEqual(["\\Flagged", "\\Seen"]);
    await mailbox.setFlags([id], { remove: ["\\Seen"] });
    const message = await mailbox.readMessage(id, "metadata");
    expect(message.labelIds).toContain("UNREAD");
    expect(message.labelIds).toContain("STARRED");
  });
});
