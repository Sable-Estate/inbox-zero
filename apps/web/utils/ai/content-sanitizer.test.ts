import { describe, expect, it, vi } from "vitest";
import { emailToContentForAI, readablePreview } from "./content-sanitizer";
import { emailToContent } from "@/utils/mail";
import { readableText } from "./readable-text";

vi.mock("server-only", () => ({}));

const SECRET = "SECRETWORDS";

function read(html: string) {
  return emailToContentForAI({ textHtml: html, textPlain: "", snippet: "" });
}

function tagChars(text: string) {
  return [...text]
    .map((char) => String.fromCodePoint(0xe_00_00 + char.charCodeAt(0)))
    .join("");
}

describe("emailToContentForAI hidden text", () => {
  it.each([
    ["hidden attribute", `<p>Hello</p><p hidden>${SECRET}</p>`],
    ["display none", `<p>Hello</p><div style="display:none">${SECRET}</div>`],
    [
      "visibility hidden",
      `<p>Hello</p><div style="visibility: hidden">${SECRET}</div>`,
    ],
    ["font size 0", `<p>Hello</p><span style="font-size:0px">${SECRET}</span>`],
    ["opacity 0", `<p>Hello</p><span style="opacity:0">${SECRET}</span>`],
    [
      "far off screen",
      `<p>Hello</p><div style="position:absolute;left:-9999px">${SECRET}</div>`,
    ],
    [
      "negative text indent",
      `<p>Hello</p><div style="text-indent:-9999px">${SECRET}</div>`,
    ],
    [
      "clipped to nothing",
      `<p>Hello</p><div style="position:absolute;clip:rect(0,0,0,0)">${SECRET}</div>`,
    ],
    [
      "clip path",
      `<p>Hello</p><div style="clip-path:inset(100%)">${SECRET}</div>`,
    ],
    [
      "zero height with overflow hidden",
      `<p>Hello</p><div style="height:0;overflow:hidden">${SECRET}</div>`,
    ],
    [
      "zero width with overflow hidden",
      `<p>Hello</p><div style="width:0px; overflow:hidden">${SECRET}</div>`,
    ],
    [
      "max height 0 with overflow hidden",
      `<p>Hello</p><div style="max-height:0;overflow:hidden">${SECRET}</div>`,
    ],
    [
      "transparent colour",
      `<p>Hello</p><span style="color:transparent">${SECRET}</span>`,
    ],
    [
      "white text when no background is set",
      `<p>Hello</p><span style="color:#ffffff">${SECRET}</span>`,
    ],
    [
      "nearly white text on white",
      `<p>Hello</p><span style="color:rgb(254,254,254)">${SECRET}</span>`,
    ],
    [
      "text colour equal to its own background",
      `<p>Hello</p><span style="color:#336699;background-color:#336699">${SECRET}</span>`,
    ],
    [
      "text colour equal to the background of a parent",
      `<p>Hello</p><div style="background:#112233"><table><tr><td><p style="color:#112233">${SECRET}</p></td></tr></table></div>`,
    ],
    [
      "text colour set on a parent and background on another",
      `<p>Hello</p><table bgcolor="#000000"><tr><td style="color:#000"><b>${SECRET}</b></td></tr></table>`,
    ],
    [
      "font colour attribute",
      `<p>Hello</p><font color="white">${SECRET}</font>`,
    ],
    ["comment", `<p>Hello</p><!-- ${SECRET} -->`],
    [
      "style block by class",
      `<style>.pre { display: none !important; }</style><p>Hello</p><span class="x pre">${SECRET}</span>`,
    ],
    [
      "style block by id",
      `<style>#ghost{opacity:0}</style><p>Hello</p><div id="ghost">${SECRET}</div>`,
    ],
    [
      "style block by element",
      `<style>aside { visibility:hidden }</style><p>Hello</p><aside>${SECRET}</aside>`,
    ],
    [
      "style block colour rule",
      `<style>.w{color:#fff}</style><p>Hello</p><span class="w">${SECRET}</span>`,
    ],
    [
      "style block with a selector list",
      `<style>.a, .b { font-size: 0 }</style><p>Hello</p><span class="b">${SECRET}</span>`,
    ],
    [
      "hidden preview line",
      `<div style="display:none;max-height:0;overflow:hidden">${SECRET} &zwnj;&nbsp;&zwnj;&nbsp;</div><p>Hello</p>`,
    ],
  ])("removes %s", (_name, html) => {
    const text = read(html);
    expect(text).not.toContain(SECRET);
    expect(text).toContain("Hello");
  });

  it("removes invisible unicode, including tag characters", () => {
    const text = read(
      `<p>Hel\u200Blo\u2060 wor\u00ADld ${tagChars(SECRET)}\uFEFF</p>`,
    );
    expect(text).toBe("Hello world");
    expect(readableText(`a${tagChars(SECRET)}b`)).toBe("ab");
  });

  it("removes runs of zero width characters that carry hidden data", () => {
    expect(readableText("sale\u200C\u200D\u200C\u200D\u200Cnow")).toBe(
      "salenow",
    );
    expect(readableText("sale\u200Cnow")).toBe("salenow");
  });

  it("removes hidden text in plain text emails too", () => {
    expect(
      emailToContentForAI({
        textPlain: `Hi${tagChars(SECRET)} there\u200B`,
        textHtml: "",
        snippet: "",
      }),
    ).toBe("Hi there");
  });

  it("keeps hidden text out of the snippet fallback", () => {
    expect(
      emailToContentForAI({
        textPlain: "",
        textHtml: "",
        snippet: `Hi ${tagChars(SECRET)}there`,
      }),
    ).toBe("Hi there");
  });
});

describe("emailToContentForAI keeps visible text", () => {
  const newsletter = `<html><head><style>
    body { margin:0; background:#ffffff; color:#222 }
    .btn { background:#0055cc; color:#ffffff; padding:8px }
    .footer { color:#999999; font-size:11px }
    @media (max-width:600px){ .desktop { display:none } }
  </style></head><body>
    <table width="600"><tr><td><h1>Weekly digest</h1>
    <p>Top stories</p><a class="btn" href="https://example.com">Read more</a>
    <p class="desktop">Desktop only line</p>
    <p class="footer">You are receiving this because you subscribed</p>
    </td></tr></table></body></html>`;

  it.each([
    [
      "a normal newsletter",
      newsletter,
      [
        "Weekly digest",
        "Top stories",
        "Read more",
        "Desktop only line",
        "You are receiving this",
      ],
    ],
    [
      "a dark design",
      `<div style="background:#111111"><p style="color:#eeeeee">Light on dark</p><p style="color:white">White on dark</p></div>`,
      ["Light on dark", "White on dark"],
    ],
    [
      "white text on a dark parent background",
      `<table style="background-color:#000"><tr><td bgcolor="#000000"><font color="#ffffff">Banner text</font></td></tr></table>`,
      ["Banner text"],
    ],
    [
      "a button with white text on its own colour",
      `<a style="background-color:#ff6600;color:#ffffff">Buy now</a>`,
      ["Buy now"],
    ],
    [
      "a white text over a background image",
      `<div style="background-image:url(https://example.com/a.png)"><p style="color:#fff">Hero text</p></div>`,
      ["Hero text"],
    ],
    [
      "grey text on white",
      `<p style="color:#888888">Quiet text</p>`,
      ["Quiet text"],
    ],
    [
      "a quoted reply",
      `<p>Sounds good</p><blockquote class="gmail_quote"><p>On Monday Sam wrote:</p><p>Shall we meet?</p></blockquote>`,
      ["Sounds good", "On Monday Sam wrote", "Shall we meet?"],
    ],
    [
      "a table",
      "<table><tr><th>Item</th><th>Price</th></tr><tr><td>Tea</td><td>3</td></tr></table>",
      ["Item", "Price", "Tea"],
    ],
    [
      "right to left writing",
      `<p dir="rtl" style="text-align:right">مرحبا بالعالم \u200F(שלום)</p>`,
      ["مرحبا بالعالم", "שלום"],
    ],
    [
      "a small margin and a visible clip",
      `<div style="margin-left:-8px;overflow:hidden;height:40px">Shifted a bit</div>`,
      ["Shifted a bit"],
    ],
    [
      "a zero height box without overflow hidden",
      `<div style="height:0">Still shown</div>`,
      ["Still shown"],
    ],
    ["opacity below one", `<p style="opacity:0.6">Dimmed</p>`, ["Dimmed"]],
    [
      "a rule that only applies on small screens",
      `<style>@media print{.p{display:none}}</style><p class="p">Printed too</p>`,
      ["Printed too"],
    ],
    [
      "a class that no rule mentions",
      `<style>.a{display:none}</style><p class="b">Visible</p>`,
      ["Visible"],
    ],
  ])("loses nothing in %s", (_name, html, expected) => {
    const text = read(html);
    for (const part of expected)
      expect(text.toLowerCase()).toContain(part.toLowerCase());
  });

  it("keeps emoji joined by a zero width joiner", () => {
    const family = "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}";
    const flag = "\u{1F3F3}\uFE0F\u200D\u{1F308}";
    expect(readableText(`Hi ${family} ${flag}`)).toBe(`Hi ${family} ${flag}`);
    expect(read(`<p>Hi ${family} ${flag}</p>`)).toBe(`Hi ${family} ${flag}`);
  });

  it("keeps joiners that scripts need", () => {
    const persian = "می\u200Cخواهم";
    const hindi = "क्\u200Dष";
    expect(readableText(persian)).toBe(persian);
    expect(readableText(hindi)).toBe(hindi);
  });

  it("keeps ordinary punctuation, accents and CJK text", () => {
    const sample = "Café — “quoted” 日本語 \u2019 ½";
    expect(readableText(sample)).toBe(sample);
  });
});

describe("emailToContentForAI broken html", () => {
  it.each([
    "<div><p>Hello <b>world",
    "<<<>>><p style='display:none>x</p>Hello",
    "<style>.a{ display:none",
    '<p style="color:">Hello</p>',
    "</div></p></span>Hello",
    `<style>${"{".repeat(2000)}</style>Hello`,
  ])("never throws on %s", (html) => {
    expect(() => read(html)).not.toThrow();
  });

  it("falls back to plain text with the same cleaning", () => {
    const text = emailToContentForAI({
      textHtml: `<p>${"<b>".repeat(10)}Hello\u200B</p>`,
      textPlain: "",
      snippet: "",
    });
    expect(text).toContain("Hello");
    expect(text).not.toContain("\u200B");
  });
});

describe("readablePreview", () => {
  it("drops the preview line a sender hides on purpose", () => {
    const preview = readablePreview({
      snippet: `${SECRET} Hello there friend`,
      textHtml: `<div style="display:none">${SECRET}</div><p>Hello there friend</p>`,
      textPlain: "",
    });
    expect(preview).toBe("Hello there friend");
  });

  it("strips invisible characters when only a snippet exists", () => {
    expect(
      readablePreview({
        snippet: `Hi${tagChars(SECRET)}\u200B there`,
        textHtml: "",
        textPlain: "",
      }),
    ).toBe("Hi there");
  });

  it("keeps the provider's preview when nothing in the body is hidden", () => {
    expect(
      readablePreview({
        snippet: "Can we meet Thursday?",
        textHtml: "<p>Something else entirely</p>",
        textPlain: "",
      }),
    ).toBe("Can we meet Thursday?");
  });

  it("falls back to the visible start when the whole preview was hidden", () => {
    expect(
      readablePreview({
        snippet: `${SECRET} and more padding text`,
        textHtml: `<div style="display:none">${SECRET} and more padding text that goes on</div><p>Hello visible</p>`,
        textPlain: "",
      }),
    ).toBe("Hello visible");
  });

  it("returns an empty string without a snippet or body", () => {
    expect(readablePreview({ snippet: "", textHtml: "", textPlain: "" })).toBe(
      "",
    );
  });
});

describe("speed", () => {
  it("adds under 300 ms to a 2 MB email", () => {
    const row = `<tr><td style="padding:4px;color:#222222" class="cell">Row of normal text ${"lorem ipsum ".repeat(6)}</td><td><a href="https://example.com/x?y=1">link</a></td></tr>`;
    const html = `<html><head><style>.cell{font-size:14px}.pre{display:none}</style></head><body><table>${row.repeat(Math.ceil(2_000_000 / row.length))}</table></body></html>`;
    expect(html.length).toBeGreaterThan(2_000_000);
    const email = { textHtml: html, textPlain: "", snippet: "" };

    const median = (run: () => unknown) => {
      run();
      const times = [1, 2, 3].map(() => {
        const start = performance.now();
        run();
        return performance.now() - start;
      });
      return times.sort((a, b) => a - b)[1];
    };

    const added =
      median(() => emailToContentForAI(email)) -
      median(() => emailToContent(email));
    expect(added).toBeLessThan(300);
  });

  it("adds under 100 ms to a page of 50 previews", () => {
    const email = {
      textHtml: `<style>.p{display:none}</style><div class="p">hidden</div><p style="color:#222">${"Normal text. ".repeat(300)}</p>`,
      textPlain: "",
      snippet: "Normal text.",
    };
    const start = performance.now();
    for (let index = 0; index < 50; index++) readablePreview(email);
    expect(performance.now() - start).toBeLessThan(100);
  });
});
