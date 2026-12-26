import { describe, expect, it } from "vitest";
import { MESSAGE_FIELDS } from "@/utils/engine/mail/gmail-read";
import { mapGmailMessage } from "@/utils/engine/mail/gmail-map";

describe("mapGmailMessage", () => {
  const message = {
    id: "abc",
    threadId: "thr",
    historyId: "77",
    internalDate: "1766656800000",
    labelIds: ["INBOX", "Label_1", "STARRED"],
    sizeEstimate: 900,
    payload: {
      headers: [
        { name: "Subject", value: "Plan" },
        { name: "From", value: '"Doe, Jo" <Jo@Example.invalid>' },
        { name: "To", value: "A <A@x.invalid>, b@x.invalid" },
        { name: "Cc", value: "c@x.invalid" },
        { name: "Bcc", value: "secret@x.invalid" },
        { name: "References", value: "<r1> <r2>" },
      ],
      parts: [
        { filename: "a.pdf", mimeType: "application/pdf", body: { size: 5 } },
        {
          filename: "logo.png",
          mimeType: "image/png",
          headers: [{ name: "Content-ID", value: "<c>" }],
          body: { size: 1 },
        },
        {
          parts: [
            { filename: "b.txt", mimeType: "text/plain", body: { size: 2 } },
          ],
        },
      ],
    },
  };

  it("maps people in lower case, own labels only, and one item per real attachment", () => {
    const mapped = mapGmailMessage({
      message,
      userLabels: new Map([["Label_1", "clients"]]),
      version: 5,
    });
    const [mail, ...files] = mapped.items;
    expect(mail).toMatchObject({
      item_id: "abc",
      kind: "email",
      title: "Plan",
      labels: ["clients"],
      container: { thread: "thr", folder: "inbox" },
      links: { references: ["<r1>", "<r2>"], provider_thread_id: "thr" },
    });
    expect(mail.people?.map((p) => [p.role, p.address])).toEqual([
      ["from", "jo@example.invalid"],
      ["to", "a@x.invalid"],
      ["to", "b@x.invalid"],
      ["cc", "c@x.invalid"],
    ]);
    expect(files.map((f) => [f.item_id, f.title, f.version])).toEqual([
      ["abc/file/1", "a.pdf", 5],
      ["abc/file/2", "b.txt", 5],
    ]);
    expect(JSON.stringify(mapped)).not.toContain("secret@");
    expect(mapped.mark).toBe("77");
  });

  it("leaves out only pictures shown inside the text", () => {
    const part = (filename: string, mimeType: string, headers: object[]) => ({
      filename,
      mimeType,
      headers,
      body: { size: 1 },
    });
    const mapped = mapGmailMessage({
      message: {
        id: "m",
        internalDate: "1",
        payload: {
          headers: [],
          parts: [
            part("cid.pdf", "application/pdf", [
              { name: "Content-ID", value: "<c>" },
            ]),
            part("inline.pdf", "application/pdf", [
              { name: "Content-Disposition", value: "inline" },
            ]),
            part("pic.png", "image/png", [
              { name: "Content-Disposition", value: "inline" },
            ]),
            part("cid.png", "image/png", [
              { name: "Content-ID", value: "<c>" },
            ]),
            part("real.png", "image/png", [
              { name: "Content-Disposition", value: "attachment" },
              { name: "Content-ID", value: "<c>" },
            ]),
          ],
        },
      },
      userLabels: new Map(),
      version: 1,
    });
    expect(
      mapped.items.filter((i) => i.kind === "file").map((i) => i.title),
    ).toEqual(["cid.pdf", "inline.pdf", "real.png"]);
  });

  it("asks Gmail for headers, sizes and names only", () => {
    expect(MESSAGE_FIELDS).not.toMatch(/snippet|raw|data/);
    expect(MESSAGE_FIELDS.split("parts(").length - 1).toBe(4);
  });
});
