import { describe, expect, it } from "vitest";
import type { gmail_v1 } from "@googleapis/gmail";
import { gmailMark, mapGmailMessage } from "@/utils/engine/mail/gmail-map";
import {
  mapOutlookMessage,
  outlookMark,
  withoutBulkMark,
} from "@/utils/engine/mail/outlook-map";
import { listSelect } from "@/utils/engine/mail/outlook-graph";
import type { GraphMessage } from "@/utils/engine/mail/outlook-graph";

type Headers = Record<string, string>;

const cases: [string, Headers, boolean, boolean][] = [
  [
    "a newsletter",
    { "List-Unsubscribe": "<mailto:u@news.invalid>" },
    false,
    true,
  ],
  ["List-Id only", { "List-Id": "<weekly.news.invalid>" }, false, true],
  [
    "a discussion group with List-Post",
    {
      "List-Id": "<talk.group.invalid>",
      "List-Unsubscribe": "<mailto:leave@group.invalid>",
      "List-Post": "<mailto:talk@group.invalid>",
    },
    false,
    false,
  ],
  ["Precedence bulk", { Precedence: "bulk" }, false, true],
  ["Precedence junk", { Precedence: "Junk" }, false, true],
  ["Precedence list alone", { Precedence: "list" }, false, false],
  [
    "List-Post: NO is no address",
    { "List-Id": "<a.invalid>", "List-Post": "NO" },
    false,
    true,
  ],
  [
    "the person's own sent mail",
    { "List-Unsubscribe": "<mailto:u@news.invalid>", "List-Id": "<a.invalid>" },
    true,
    false,
  ],
  ["no headers", {}, false, false],
];

describe("the bulk mark, Gmail", () => {
  it.each(cases)("%s", (_name, headers, sent, marked) => {
    const message = gmailMessage(headers, sent);
    const [mail] = mapGmailMessage({
      message,
      userLabels: new Map(),
      version: 1,
      bulk: true,
    }).items;
    expect(mail?.bulk).toBe(marked ? true : undefined);
    expect(JSON.stringify(mail)).not.toContain("news.invalid");
  });

  it("changes the mark only for marked mail, and only while the engine takes it", () => {
    const newsletter = gmailMessage({ "List-Id": "<a.invalid>" }, false);
    const plain = gmailMessage({}, false);
    expect(gmailMark(newsletter, false, true)).not.toBe(
      gmailMark(newsletter, false, false),
    );
    expect(gmailMark(plain, false, true)).toBe(gmailMark(plain, false, false));
    const older = mapGmailMessage({
      message: newsletter,
      userLabels: new Map(),
      version: 1,
    });
    expect(older.items[0]).not.toHaveProperty("bulk");
    expect(older.mark).toBe(gmailMark(newsletter, false, false));
  });
});

describe("the bulk mark, Outlook", () => {
  it.each(cases)("%s", (_name, headers, sent, marked) => {
    const message = outlookMessage(headers);
    const [mail] = mapOutlookMessage({
      message,
      folder: { folder: sent ? "sent" : "inbox", keptOut: false } as never,
      version: 1,
      bulk: true,
    }).items;
    expect(mail?.bulk).toBe(marked ? true : undefined);
    expect(JSON.stringify(mail)).not.toContain("news.invalid");
  });

  it("a missing list of headers is no mark", () => {
    const [mail] = mapOutlookMessage({
      message: { id: "m", receivedDateTime: "2026-12-01T10:00:00Z" },
      folder: { folder: "inbox", keptOut: false } as never,
      version: 1,
      bulk: true,
    }).items;
    expect(mail).not.toHaveProperty("bulk");
  });

  it("changes the mark only for marked mail, and a check without headers still matches", () => {
    const newsletter = outlookMessage({ "List-Id": "<a.invalid>" });
    const plain = outlookMessage({});
    const marked = outlookMark(newsletter, { bulk: true });
    expect(marked).not.toBe(outlookMark(newsletter));
    expect(outlookMark(plain, { bulk: true })).toBe(outlookMark(plain));
    expect(withoutBulkMark(marked)).toBe(outlookMark(newsletter));
    expect(withoutBulkMark(outlookMark(plain))).toBe(outlookMark(plain));
  });

  it("asks for the headers in the same list request, only while the engine takes them", () => {
    expect(listSelect({ bcc: true, bulk: true })).toContain(
      "internetMessageHeaders",
    );
    expect(listSelect({ bcc: true, bulk: false })).not.toContain(
      "internetMessageHeaders",
    );
  });
});

function gmailMessage(
  headers: Headers,
  sent: boolean,
): gmail_v1.Schema$Message {
  return {
    id: "g1",
    historyId: "5",
    internalDate: "1766656800000",
    labelIds: [sent ? "SENT" : "INBOX"],
    payload: {
      headers: [
        { name: "From", value: "a@x.invalid" },
        ...Object.entries(headers).map(([name, value]) => ({ name, value })),
      ],
    },
  };
}

function outlookMessage(headers: Headers): GraphMessage {
  return {
    id: "o1",
    changeKey: "ck",
    parentFolderId: "F",
    receivedDateTime: "2026-12-01T10:00:00Z",
    from: { emailAddress: { address: "a@x.invalid" } },
    internetMessageHeaders: Object.entries(headers).map(([name, value]) => ({
      name,
      value,
    })),
  };
}
