import { describe, expect, it } from "vitest";
import {
  appendSentMessageOpenPixel,
  classifySentMessageOpenLoad,
  countSentMessageRecipients,
  chunkSentMessageOpenThreadIds,
  isSameOriginSentMessageOpenRequest,
  isSentMessageOpenPixelUrl,
  isSentMessageOpenToken,
  mergeSentMessageOpenResponses,
  stripSentMessageOpenPixels,
} from "./sent-message-open";

const token = "abcdefghijklmnopqrstuvwxyz012345";
const pixelUrl = `https://app.example.com/t/${token}`;

describe("isSentMessageOpenToken", () => {
  it("accepts 32-character url-safe tokens", () => {
    expect(isSentMessageOpenToken(token)).toBe(true);
  });

  it("rejects short, long, or invalid tokens", () => {
    expect(isSentMessageOpenToken("short")).toBe(false);
    expect(isSentMessageOpenToken(`${token}extra`)).toBe(false);
    expect(isSentMessageOpenToken("abcdefghijklmnopqrstuvwxyz01234/")).toBe(
      false,
    );
  });
});

describe("isSentMessageOpenPixelUrl", () => {
  it("matches absolute and relative tracking URLs", () => {
    expect(isSentMessageOpenPixelUrl(pixelUrl)).toBe(true);
    expect(isSentMessageOpenPixelUrl(`/t/${token}`)).toBe(true);
  });

  it("ignores ordinary image URLs", () => {
    expect(isSentMessageOpenPixelUrl("https://cdn.example.com/photo.png")).toBe(
      false,
    );
    expect(isSentMessageOpenPixelUrl("https://app.example.com/t/nope")).toBe(
      false,
    );
    expect(isSentMessageOpenPixelUrl("not a url")).toBe(false);
  });
});

describe("appendSentMessageOpenPixel", () => {
  it("injects the pixel before the closing body tag", () => {
    const html = appendSentMessageOpenPixel(
      "<html><body><p>Hi</p></body></html>",
      pixelUrl,
    );
    expect(html).toContain(`src="${pixelUrl}"`);
    expect(html).toMatch(/<img[\s\S]*><\/body>/i);
  });

  it("appends to html fragments", () => {
    expect(appendSentMessageOpenPixel("<p>Hi</p>", pixelUrl)).toBe(
      `<p>Hi</p><img src="${pixelUrl}" width="1" height="1" alt="" style="display:none!important;width:1px;height:1px;border:0;outline:none" />`,
    );
  });
});

describe("stripSentMessageOpenPixels", () => {
  it("removes tracking pixels from displayed html", () => {
    const html = appendSentMessageOpenPixel("<p>Hi</p>", pixelUrl);
    expect(stripSentMessageOpenPixels(html)).toBe("<p>Hi</p>");
  });

  it("leaves other images in place", () => {
    const html = `<p>Hi</p><img src="https://cdn.example.com/photo.png" alt="Photo">`;
    expect(stripSentMessageOpenPixels(html)).toBe(html);
  });

  it("strips quoted and unquoted tracking pixels from reply html", () => {
    const html = [
      "<p>Thanks</p>",
      "<blockquote>",
      `<img width=1 height=1 src=${pixelUrl} alt="">`,
      "</blockquote>",
      `<img src="https://cdn.example.com/logo.png">`,
    ].join("");

    expect(stripSentMessageOpenPixels(html)).toBe(
      '<p>Thanks</p><blockquote></blockquote><img src="https://cdn.example.com/logo.png">',
    );
  });
});

describe("isSameOriginSentMessageOpenRequest", () => {
  it("ignores pixel loads from the mail client origin", () => {
    expect(
      isSameOriginSentMessageOpenRequest({
        requestUrl: pixelUrl,
        referer: "https://app.example.com/mail/sent",
      }),
    ).toBe(true);
  });

  it("counts opens from other origins and missing referers", () => {
    expect(
      isSameOriginSentMessageOpenRequest({
        requestUrl: pixelUrl,
        referer: "https://mail.example.com/",
      }),
    ).toBe(false);
    expect(
      isSameOriginSentMessageOpenRequest({
        requestUrl: pixelUrl,
        referer: null,
      }),
    ).toBe(false);
  });
});

describe("chunkSentMessageOpenThreadIds", () => {
  it("dedupes and batches thread ids", () => {
    expect(
      chunkSentMessageOpenThreadIds(["a", "b", "a", "", "c", "d"], 2),
    ).toEqual([
      ["a", "b"],
      ["c", "d"],
    ]);
  });
});

describe("mergeSentMessageOpenResponses", () => {
  it("merges batched open maps", () => {
    expect(
      mergeSentMessageOpenResponses([
        { opens: { msg1: { openCount: 1 } } },
        { opens: { msg2: { openCount: 2 } } },
      ]),
    ).toEqual({
      opens: { msg1: { openCount: 1 }, msg2: { openCount: 2 } },
    });
  });
});

describe("classifySentMessageOpenLoad", () => {
  const createdAt = new Date("2026-12-26T12:00:00.000Z");
  const sentAt = new Date("2026-12-26T12:00:06.000Z");
  const plus = (base: Date, seconds: number) =>
    new Date(base.getTime() + seconds * 1000);
  const browser = "Mozilla/5.0 (X11; Linux x86_64) Browser/1.0";

  it.each([
    ["GET by a browser after a minute", "GET", browser, 60, "person"],
    ["HEAD", "HEAD", browser, 60, "automatic"],
    ["head in lower case", "head", browser, 60, "automatic"],
    ["Apple Mail Privacy Protection", "GET", "Mozilla/5.0", 60, "automatic"],
    ["Apple with spaces around", "GET", " Mozilla/5.0 ", 60, "automatic"],
    ["no user agent", "GET", null, 60, "automatic"],
    ["empty user agent", "GET", "", 60, "automatic"],
    ["after 2 seconds", "GET", browser, 2, "automatic"],
    ["after 9 seconds", "GET", browser, 9, "automatic"],
    ["exactly 10 seconds", "GET", browser, 10, "automatic"],
    ["after 11 seconds", "GET", browser, 11, "person"],
    [
      "Gmail picture proxy",
      "GET",
      "Mozilla/5.0 (Windows NT 5.1; rv:11.0) Gecko Firefox/11.0 (via ggpht.com GoogleImageProxy)",
      60,
      "person",
    ],
    [
      "Outlook after download pictures",
      "GET",
      "Microsoft Office/16.0 (Windows NT 10.0; Microsoft Outlook 16.0)",
      3600,
      "person",
    ],
  ])("after the provider accepted the mail: %s", (_name, method, userAgent, seconds, expected) => {
    expect(
      classifySentMessageOpenLoad({
        method,
        userAgent,
        createdAt,
        sentAt,
        loadedAt: plus(sentAt, seconds),
      }),
    ).toBe(expected);
  });

  it.each([
    ["1 second after the row was made", 1, "automatic"],
    ["59 seconds after the row was made", 59, "automatic"],
    ["exactly 60 seconds after", 60, "person"],
    ["2 minutes after", 120, "person"],
  ])("with the sent time never written: %s", (_name, seconds, expected) => {
    expect(
      classifySentMessageOpenLoad({
        method: "GET",
        userAgent: browser,
        createdAt,
        sentAt: null,
        loadedAt: plus(createdAt, seconds),
      }),
    ).toBe(expected);
  });

  it("counts a load before the sent time as automatic", () => {
    expect(
      classifySentMessageOpenLoad({
        method: "GET",
        userAgent: browser,
        createdAt,
        sentAt,
        loadedAt: plus(createdAt, 1),
      }),
    ).toBe("automatic");
  });
});

describe("countSentMessageRecipients", () => {
  it("counts each address once across to, cc and bcc", () => {
    expect(
      countSentMessageRecipients({
        to: '"Doe, Jo" <jo@example.com>, Al <al@example.com>',
        cc: "JO@example.com",
      }),
    ).toBe(2);
  });

  it("keeps recipients it cannot parse apart", () => {
    expect(countSentMessageRecipients({ to: "Team A;, Team B;" })).toBe(2);
  });

  it("is 1 for one recipient and 0 for none", () => {
    expect(countSentMessageRecipients({ to: "a@example.com" })).toBe(1);
    expect(countSentMessageRecipients(undefined)).toBe(0);
  });
});
