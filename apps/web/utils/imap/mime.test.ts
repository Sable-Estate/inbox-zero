import iconv from "iconv-lite";
import { describe, expect, it } from "vitest";
import {
  mapEmail,
  listAttachmentLeaves,
  parseMessageSource,
} from "@/utils/imap/mime";
import { decodeMessageId, encodeMessageId } from "@/utils/imap/ids";
import { detectFolderRoles } from "@/utils/imap/folders";
import { assignThreadId, threadIdForRoot } from "@/utils/imap/threading";

const context = { id: "m1", threadId: "t1", labelIds: [] };

// iconv-lite has no ISO-2022-JP encoder, so kana are written by hand.
function encodeText(charset: string, text: string): Buffer {
  if (charset !== "ISO-2022-JP") return iconv.encode(text, charset);
  const bytes: number[] = [0x1b, 0x24, 0x42];
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    const base = code >= 0x30_a1 ? 0x25_21 - 0x30_a1 : 0x24_21 - 0x30_41;
    const jis = code + base;
    bytes.push(jis >> 8, jis & 0xff);
  }
  bytes.push(0x1b, 0x28, 0x42);
  return Buffer.from(bytes);
}

function encodedWord(charset: string, text: string) {
  return `=?${charset}?B?${encodeText(charset, text).toString("base64")}?=`;
}

function multipart(
  charset: string,
  subject: string,
  body: string,
  filename: string,
) {
  const b64 = (text: string) => encodeText(charset, text).toString("base64");
  return Buffer.from(
    [
      "From: =?UTF-8?B?5byg5LiJ?= <a@example.test>",
      "To: person@example.test",
      `Subject: ${encodedWord(charset, subject)}`,
      "Message-ID: <x1@example.test>",
      "MIME-Version: 1.0",
      'Content-Type: multipart/mixed; boundary="BOUND"',
      "",
      "--BOUND",
      `Content-Type: text/plain; charset=${charset}`,
      "Content-Transfer-Encoding: base64",
      "",
      b64(body),
      "--BOUND",
      `Content-Type: application/octet-stream; name="${encodedWord(charset, filename)}"`,
      `Content-Disposition: attachment; filename="${encodedWord(charset, filename)}"`,
      "Content-Transfer-Encoding: base64",
      "",
      Buffer.from("file-bytes").toString("base64"),
      "--BOUND--",
      "",
    ].join("\r\n"),
  );
}

describe("encodings", () => {
  it.each([
    ["GB18030", "你好，世界 𠀀", "正文：这是一封测试邮件", "报告.txt"],
    ["GBK", "季度报告", "你好，这是正文", "附件.txt"],
    ["GB2312", "会议通知", "明天开会", "议程.txt"],
    ["Big5", "測試郵件", "這是內文", "附件.txt"],
    ["ISO-2022-JP", "テスト", "こんにちは", "ファイル"],
  ])("reads %s subject, body and attachment name", async (charset, subject, body, filename) => {
    const parsed = await parseMessageSource(
      multipart(charset, subject, body, filename),
      context,
      {},
    );
    expect(parsed.subject).toBe(subject);
    expect(parsed.textPlain?.trim()).toBe(body);
    expect(parsed.attachments?.[0]?.filename).toBe(filename);
    expect(parsed.headers.from).toContain("张三");
  });
});

describe("attachments", () => {
  it("lists the body-less leaves as attachments in order", () => {
    const leaves = listAttachmentLeaves({
      type: "multipart/mixed",
      childNodes: [
        { part: "1", type: "text/plain" },
        { part: "2", type: "application/pdf", disposition: "attachment" },
        { part: "3", type: "text/plain", disposition: "attachment" },
      ],
    } as never);
    expect(leaves.map((l) => l.part)).toEqual(["2", "3"]);
  });

  it("maps inline pictures apart from attachments", () => {
    const parsed = mapEmail(
      {
        headers: [],
        attachments: [
          {
            filename: "a.png",
            mimeType: "image/png",
            contentId: "<c1>",
            disposition: "inline",
            content: new ArrayBuffer(3),
          },
          {
            filename: "b.pdf",
            mimeType: "application/pdf",
            disposition: "attachment",
            content: new ArrayBuffer(5),
          },
        ],
        to: [],
      } as never,
      context,
      {},
    );
    expect(parsed.inline).toHaveLength(1);
    expect(parsed.attachments?.map((a) => a.filename)).toEqual(["b.pdf"]);
  });
});

describe("message ids", () => {
  it("round-trips a folder with non-ASCII letters", () => {
    const ref = { folder: "工作/项目", uidValidity: 4_000_000_000, uid: 7 };
    expect(decodeMessageId(encodeMessageId(ref))).toEqual(ref);
  });

  it("rejects ids that are not ours", () => {
    expect(decodeMessageId("abc")).toBeNull();
    expect(decodeMessageId("imap.x.y.z")).toBeNull();
  });
});

describe("folders", () => {
  it("prefers special-use marks over names", () => {
    const roles = detectFolderRoles([
      { path: "INBOX" },
      { path: "Mine", specialUse: "\\Sent" },
      { path: "Sent" },
    ]);
    expect(roles.sent).toBe("Mine");
  });

  it("falls back to English and Chinese names", () => {
    const roles = detectFolderRoles([
      { path: "INBOX" },
      { path: "已发送" },
      { path: "草稿箱" },
      { path: "垃圾邮件" },
      { path: "已删除邮件" },
      { path: "归档" },
      { path: "我的项目" },
    ]);
    expect(roles).toEqual({
      inbox: "INBOX",
      sent: "已发送",
      drafts: "草稿箱",
      junk: "垃圾邮件",
      trash: "已删除邮件",
      archive: "归档",
    });
  });
});

describe("threads", () => {
  it("joins replies by headers across folders", () => {
    const first = assignThreadId({ messageId: "<a@x>" }, []);
    const reply = assignThreadId(
      { messageId: "<b@x>", inReplyTo: "<a@x>", references: "<a@x>" },
      [{ messageId: "<a@x>", threadId: first.threadId }],
    );
    expect(reply.threadId).toBe(first.threadId);
  });

  it("never joins two messages by subject alone", () => {
    const a = assignThreadId({ messageId: "<a@x>" }, []);
    const b = assignThreadId({ messageId: "<b@x>" }, [
      { messageId: "<a@x>", threadId: a.threadId },
    ]);
    expect(b.threadId).not.toBe(a.threadId);
  });

  it("starts a reply whose parent is unknown in the parent's thread", () => {
    const reply = assignThreadId(
      { messageId: "<b@x>", inReplyTo: "<a@x>", references: "<a@x>" },
      [],
    );
    expect(reply.threadId).toBe(threadIdForRoot("<a@x>"));
  });
});
