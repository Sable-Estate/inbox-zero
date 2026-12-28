import { describe, expect, it, vi } from "vitest";
import {
  emailToContentForAI,
  readableData,
  readableDescription,
  readablePreview,
  TOOL_HTML_KEYS,
} from "./content-sanitizer";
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

describe("emailToContentForAI elements a browser does not show", () => {
  it.each([
    ["noscript", `<p>Hello</p><noscript>${SECRET}</noscript>`],
    ["rp", `<ruby>x<rp>${SECRET}</rp></ruby><p>Hello</p>`],
  ])("takes out %s", (_name, html) => {
    const text = read(html);
    expect(text).toContain("Hello");
    expect(text).not.toContain(SECRET);
  });
});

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
  const sized = (unit: string, length: number) =>
    unit.repeat(Math.ceil(length / unit.length));
  const twoMegabytes = (unit: string) => sized(unit, 2_000_000);
  // Best of several rounds, the runs taking turns so that load on the machine
  // falls on each of them alike.
  const fastestOfEach = (runs: (() => unknown)[]) => {
    const best = runs.map(() => Number.POSITIVE_INFINITY);
    for (const run of runs) run();
    for (let round = 0; round < 5; round++) {
      runs.forEach((run, index) => {
        const start = performance.now();
        run();
        best[index] = Math.min(best[index], performance.now() - start);
      });
    }
    return best;
  };

  it.each([
    [
      "a table newsletter with a style block",
      (length: number) =>
        `<html><head><style>.cell{font-size:14px}.pre{display:none}</style></head><body><table>${sized(`<tr><td style="padding:4px;color:#222222" class="cell">Row of normal text ${"lorem ipsum ".repeat(6)}</td><td><a href="https://example.com/x?y=1">link</a></td></tr>`, length)}</table></body></html>`,
    ],
    [
      "flat paragraphs",
      (length: number) => sized("<p>hello world text</p>", length),
    ],
    [
      "many hidden lines",
      (length: number) =>
        sized(
          '<div style="display:none">hidden text here</div><p>shown</p>',
          length,
        ),
    ],
    [
      "descendant rules for classes in use",
      (length: number) =>
        `<style>${Array.from({ length: 40 }, (_, index) => `table .c${index} td{color:#222}`).join("")}</style><table>${sized(`<tr><td class="c1">${"lorem ipsum ".repeat(6)}</td></tr>`, length)}</table>`,
    ],
  ])(
    "grows linearly and adds little to a 2 MB email of %s",
    (_name, make) => {
      const full = { textHtml: make(2_000_000), textPlain: "", snippet: "" };
      const quarter = { textHtml: make(500_000), textPlain: "", snippet: "" };
      expect(full.textHtml.length).toBeGreaterThan(1_900_000);

      const [fullTime, quarterTime, plainTime] = fastestOfEach([
        () => emailToContentForAI(full),
        () => emailToContentForAI(quarter),
        () => emailToContent(full),
      ]);

      // Four times the mail costs four times as long when the work is linear
      // and sixteen times when it is quadratic.
      expect(fullTime / quarterTime).toBeLessThan(8);
      expect(fullTime - plainTime).toBeLessThan(3 * plainTime);
    },
    120_000,
  );

  it("reads a 2 MB email of comments between text in under a second", () => {
    const email = {
      textHtml: twoMegabytes("<!-- a -->x"),
      textPlain: "",
      snippet: "",
    };
    const [time] = fastestOfEach([() => emailToContentForAI(email)]);
    expect(time).toBeLessThan(1000);
  }, 60_000);

  it("costs a page of 50 previews less than reading their bodies", () => {
    const email = {
      textHtml: `<style>.p{display:none}</style><div class="p">hidden</div><p style="color:#222">${"Normal text. ".repeat(300)}</p>`,
      textPlain: "",
      snippet: "Normal text.",
    };
    const fiftyTimes = (run: () => unknown) => () => {
      for (let index = 0; index < 50; index++) run();
    };
    const [previews, bodies] = fastestOfEach([
      fiftyTimes(() => readablePreview(email)),
      fiftyTimes(() => emailToContent(email)),
    ]);
    expect(readablePreview(email)).toBe("Normal text.");
    expect(previews).toBeLessThan(bodies);
  });
});

describe("emailToContentForAI inherited and cascaded styles", () => {
  it.each([
    [
      "a zero font size wrapper whose children set a real size",
      `<table><tr><td style="font-size:0px"><div style="font-size:13px">Hello</div></td></tr></table>`,
      ["Hello"],
    ],
    [
      "hidden visibility with a visible child",
      `<div style="visibility:hidden"><p style="visibility:visible">Hello</p></div>`,
      ["Hello"],
    ],
    [
      "a transparent background on a dark parent",
      `<div style="background:#000"><span style="background:transparent;color:#fff">Hello</span></div>`,
      ["Hello"],
    ],
    [
      "a named dark background in the shorthand",
      `<p style="background:midnightblue;color:white">Hello</p>`,
      ["Hello"],
    ],
    [
      "a gradient with a vendor prefix",
      `<p style="background:-webkit-linear-gradient(#000,#111);color:#fff">Hello</p>`,
      ["Hello"],
    ],
    [
      "a later shorthand that replaces an earlier colour",
      `<p style="background-color:#fff;background:#000;color:#fff">Hello</p>`,
      ["Hello"],
    ],
    [
      "a colour over an image",
      `<p style="background:url(a.png);background-color:#fff;color:#fff">Hello</p>`,
      ["Hello"],
    ],
    [
      "a background attribute image",
      `<table background="hero.jpg"><tr><td style="color:#fff">Hello</td></tr></table>`,
      ["Hello"],
    ],
    [
      "a screen rule that shows what an earlier rule hid",
      `<style>.x{display:none}@media screen{.x{display:block}}</style><p class="x">Hello</p>`,
      ["Hello"],
    ],
    [
      "a screen rule that gives a dark background",
      `<style>@media screen{.x{background:#000}}</style><p class="x" style="color:#fff">Hello</p>`,
      ["Hello"],
    ],
    [
      "a rule only for small screens that darkens the background",
      `<style>@media (max-width:480px){.x{background:#000}}</style><p class="x" style="color:#fff">Hello</p>`,
      ["Hello"],
    ],
    [
      "a gradient heading with transparent text",
      `<div style="background:linear-gradient(#f00,#00f);-webkit-background-clip:text;color:transparent">Hello</div>`,
      ["Hello"],
    ],
    [
      "a link in a white paragraph",
      `<p style="color:#fff"><a href="https://example.com">Hello</a></p>`,
      ["Hello"],
    ],
    [
      "a tall box with zero height and a minimum height",
      `<div style="height:0;min-height:100px;overflow:hidden">Hello</div>`,
      ["Hello"],
    ],
    [
      "a clip without absolute positioning",
      `<div style="clip:rect(0,0,0,0)">Hello</div>`,
      ["Hello"],
    ],
    [
      "a bogus display value after a real one",
      `<div style="display:block;display:bogus">Hello</div>`,
      ["Hello"],
    ],
  ])("keeps %s", (_name, html, expected) => {
    const text = read(html);
    for (const part of expected) expect(text).toContain(part);
  });

  it.each([
    [
      "a link without a destination in white text",
      `<p style="color:#fff"><a>${SECRET}</a></p>`,
    ],
    [
      "a colour attribute without a hash",
      `<font color="ffffff">${SECRET}</font>`,
    ],
    [
      "a background attribute without a hash",
      `<table bgcolor="112233"><tr><td style="color:#112233">${SECRET}</td></tr></table>`,
    ],
    ["a CSS colour name", `<span style="color:ghostwhite">${SECRET}</span>`],
    [
      "an almost transparent colour",
      `<span style="color:rgba(0,0,0,.01)">${SECRET}</span>`,
    ],
    ["almost no opacity", `<span style="opacity:.01">${SECRET}</span>`],
    [
      "important before a later declaration",
      `<div style="display:none!important;display:block">${SECRET}</div>`,
    ],
    [
      "a value the browser ignores after a hiding one",
      `<div style="display:none;display:bogus">${SECRET}</div>`,
    ],
    [
      "a comment inside a declaration",
      `<div style="display:/**/none">${SECRET}</div>`,
    ],
    [
      "html comment marks around a style block",
      `<style><!-- .x{display:none} --></style><div class="x">${SECRET}</div>`,
    ],
    [
      "a rule inside a screen media block",
      `<style>@media screen{.x{display:none}}</style><div class="x">${SECRET}</div>`,
    ],
    [
      "a rule in a style tag for screens",
      `<style media="only screen">.x{display:none}</style><div class="x">${SECRET}</div>`,
    ],
    [
      "a descendant selector",
      `<style>div .x{display:none}</style><div><p class="x">${SECRET}</p></div>`,
    ],
    [
      "a child selector",
      `<style>table > tbody > tr > td.x{display:none}</style><table><tr><td class="x">${SECRET}</td></tr></table>`,
    ],
    [
      "a negative margin shorthand",
      `<div style="margin:0 0 0 -9999px">${SECRET}</div>`,
    ],
    [
      "a far positive offset",
      `<div style="position:absolute;left:9999px">${SECRET}</div>`,
    ],
    [
      "an offset in viewport widths",
      `<div style="position:absolute;left:-100vw">${SECRET}</div>`,
    ],
    [
      "an offset inside calc",
      `<div style="position:absolute;left:calc(-9999px)">${SECRET}</div>`,
    ],
    [
      "the inset shorthand",
      `<div style="position:absolute;inset:-9999px">${SECRET}</div>`,
    ],
    [
      "a transform far to the side",
      `<div style="transform:translateX(-1000%)">${SECRET}</div>`,
    ],
    [
      "a transform that scales to nothing",
      `<div style="transform:scale(0)">${SECRET}</div>`,
    ],
    [
      "a polygon with one point",
      `<div style="clip-path:polygon(0 0,0 0,0 0)">${SECRET}</div>`,
    ],
    [
      "a huge inset clip",
      `<div style="clip-path:inset(9999px)">${SECRET}</div>`,
    ],
    ["a tiny font shorthand", `<span style="font:1px arial">${SECRET}</span>`],
    [
      "a zero font size wrapper around plain text",
      `<div style="font-size:0">${SECRET}</div>`,
    ],
    [
      "a hidden line next to many other hidden lines",
      `${"<div hidden>x</div>".repeat(150)}<div hidden>${SECRET}</div>`,
    ],
  ])("removes %s", (_name, html) => {
    const text = read(`<p>Hello</p>${html}`);
    expect(text).not.toContain(SECRET);
    expect(text).toContain("Hello");
  });

  it("gives an empty result for an email that is hidden entirely", () => {
    expect(
      emailToContentForAI({
        textHtml: `<div style="display:none">${SECRET}</div>`,
        textPlain: SECRET,
        snippet: SECRET,
      }),
    ).toBe("");
  });

  it("cleans deeply nested markup without throwing", () => {
    const html = `${"<div>".repeat(6000)}Hello<span style="display:none">${SECRET}</span>${"</div>".repeat(6000)}`;
    const text = read(html);
    expect(text).toContain("Hello");
    expect(text).not.toContain(SECRET);
  });
});

describe("readableText details", () => {
  it("removes runs of selectors and direction marks that carry data", () => {
    expect(readableText("a\uFE0F\uFE0F\uFE0Fb")).toBe("ab");
    expect(readableText("a\u200E\u200F\u200Eb")).toBe("ab");
    expect(readableText("\u{E0100}\u{E0101}x")).toBe("x");
  });

  it("keeps one direction mark and one variation selector after a kanji", () => {
    expect(readableText("a\u200Fb")).toBe("a\u200Fb");
    expect(readableText("\u845B\u{E0100}")).toBe("\u845B\u{E0100}");
  });
});

describe("readablePreview details", () => {
  it("keeps a word that contains a hidden word", () => {
    expect(
      readablePreview({
        snippet: "Information for the meeting",
        textHtml:
          "<p>Information for the meeting</p><div hidden>formation</div>",
        textPlain: "",
      }),
    ).toBe("Information for the meeting");
  });

  it("removes a hidden line that spans several lines of markup", () => {
    expect(
      readablePreview({
        snippet: `${SECRET} line two Hello there`,
        textHtml: `<div style="display:none">${SECRET}<br>line two</div><p>Hello there</p>`,
        textPlain: "",
      }),
    ).toBe("Hello there");
  });

  it("removes a hidden line from a preview with escaped characters", () => {
    expect(
      readablePreview({
        snippet: `Don&#39;t miss ${SECRET} Hello there`,
        textHtml: `<div hidden>${SECRET}</div><p>Don't miss</p><p>Hello there</p>`,
        textPlain: "",
      }),
    ).toBe("Don't miss Hello there");
  });

  it("removes a hidden line cut off at the end of the preview", () => {
    expect(
      readablePreview({
        snippet: `Hello there ${SECRET.slice(0, 9)}…`,
        textHtml: `<p>Hello there</p><div hidden>${SECRET} and a longer hidden line</div>`,
        textPlain: "",
      }),
    ).toBe("Hello there");
  });
});

describe("readableDescription", () => {
  it("reads a html description as a reader sees it", () => {
    const text = readableDescription(
      `<p>Agenda</p><div style="display:none">${SECRET}</div><!-- ${SECRET} -->`,
    );
    expect(text).toContain("Agenda");
    expect(text).not.toContain(SECRET);
  });

  it("only cleans a description that is plain text", () => {
    expect(readableDescription("2 < 3 and 5 > 4\u200B")).toBe(
      "2 < 3 and 5 > 4",
    );
  });
});

describe("emailToContentForAI after review of nested and unusual styles", () => {
  it("keeps a link and an image inside a zero font size wrapper", () => {
    const text = emailToContentForAI(
      {
        textHtml: `<table><tr><td style="font-size:0"><a href="https://example.com/x"><span style="font-size:16px">Buy now</span></a><img alt="Summer sale" src="a.png"></td></tr></table>`,
        textPlain: "",
        snippet: "",
      },
      { includeLinkUrls: true, includeImageAltText: true },
    );
    expect(text).toContain("Buy now");
    expect(text).toContain("Summer sale");
  });

  it("drops the destination of a link that is not visible", () => {
    const text = emailToContentForAI(
      {
        textHtml: `<p>Hello</p><div style="visibility:hidden"><a href="https://example.com/${SECRET}">link ${SECRET}</a></div>`,
        textPlain: "",
        snippet: "",
      },
      { includeLinkUrls: true },
    );
    expect(text).toContain("Hello");
    expect(text).not.toContain(SECRET);
  });

  it("keeps white text on a dark box when a rule is not understood", () => {
    expect(
      read(
        `<style>td[class="hero"]{background:#036}</style><body bgcolor="#ffffff"><table><tr><td class="hero" style="color:#fff">Hello</td></tr></table></body>`,
      ),
    ).toContain("Hello");
    expect(
      read(
        `<style>@media (min-width:1px){.h{background:#036}}</style><body bgcolor="#ffffff"><p class="h" style="color:#fff">Hello</p></body>`,
      ),
    ).toContain("Hello");
  });

  it.each([
    [
      "an attribute selector",
      `<style>[data-x]{display:none}</style><div data-x="1">${SECRET}</div>`,
    ],
    [
      "an attribute value selector",
      `<style>td[class="x"]{display:none}</style><table><tr><td class="x">${SECRET}</td></tr></table>`,
    ],
    [
      "a list of media queries",
      `<style>@media screen, print{.x{display:none}}</style><div class="x">${SECRET}</div>`,
    ],
    [
      "a stray brace",
      `<style>}.x{display:none}</style><div class="x">${SECRET}</div>`,
    ],
    ["a css escape", `<div style="display:n\\6fne">${SECRET}</div>`],
    [
      "an invalid opacity after a valid one",
      `<div style="opacity:0;opacity:foo">${SECRET}</div>`,
    ],
    ["a font size in em", `<span style="font-size:0.01em">${SECRET}</span>`],
    ["a font size in percent", `<span style="font-size:1%">${SECRET}</span>`],
    ["a calc font size", `<span style="font-size:calc(0px)">${SECRET}</span>`],
    [
      "an offset in percent",
      `<div style="position:absolute;left:-9999%">${SECRET}</div>`,
    ],
    [
      "an offset in inches",
      `<div style="position:absolute;left:-100in">${SECRET}</div>`,
    ],
    [
      "a logical margin",
      `<div style="margin-inline-start:-9999px">${SECRET}</div>`,
    ],
    [
      "the translate property",
      `<div style="translate:-9999px">${SECRET}</div>`,
    ],
    ["the scale property", `<div style="scale:0">${SECRET}</div>`],
    [
      "a matrix that scales to nothing",
      `<div style="transform:matrix(0,0,0,0,0,0)">${SECRET}</div>`,
    ],
    ["a tiny scale", `<div style="transform:scale(0.001)">${SECRET}</div>`],
    [
      "a see-through white on white",
      `<span style="color:rgba(255,255,255,.99)">${SECRET}</span>`,
    ],
    [
      "a very light grey on white",
      `<span style="color:#f4f4f4">${SECRET}</span>`,
    ],
    [
      "a zero percent box",
      `<div style="height:0%;width:0%;overflow:hidden">${SECRET}</div>`,
    ],
    ["a closed dialog", `<dialog>${SECRET}</dialog>`],
    ["a data list", `<datalist><option value="${SECRET}"></option></datalist>`],
    [
      "an image sized to nothing by a style",
      `<img alt="${SECRET}" style="width:0;height:0">`,
    ],
    ["an image width given as 0px", `<img alt="${SECRET}" width="0px">`],
  ])("removes %s", (_name, html) => {
    const text = emailToContentForAI(
      { textHtml: `<p>Hello</p>${html}`, textPlain: "", snippet: "" },
      { includeImageAltText: true },
    );
    expect(text).toContain("Hello");
    expect(text).not.toContain(SECRET);
  });

  it.each([
    [
      "a minimum width that keeps a zero width box open",
      `<div style="width:0;min-width:100%;overflow:hidden">Hello</div>`,
    ],
    [
      "a table cell ellipsis",
      `<table><tr><td style="max-width:0;width:100%;overflow:hidden">Hello</td></tr></table>`,
    ],
    [
      "a zero height cell",
      `<table><tr><td style="height:0;overflow:hidden">Hello</td></tr></table>`,
    ],
    [
      "a zero height inline span",
      `<span style="height:0;overflow:hidden">Hello</span>`,
    ],
    [
      "a screen rule that shows what was hidden",
      `<style>.m{display:none}@media screen and (min-width:1px){.m{display:block!important}}</style><p class="m">Hello</p>`,
    ],
    [
      "a font element with a size inside a zero font size",
      `<div style="font-size:0"><font size="3">Hello</font></div>`,
    ],
    [
      "an initial font size inside a zero font size",
      `<div style="font-size:0"><span style="font-size:initial">Hello</span></div>`,
    ],
    [
      "a button in a white text parent",
      `<div style="color:#fff"><button>Hello</button></div>`,
    ],
    [
      "a see-through dark background",
      `<div style="background:#000"><span style="background:rgba(0,0,0,.5);color:#fff">Hello</span></div>`,
    ],
    ["light grey on white", `<span style="color:#eeeeee">Hello</span>`],
  ])("keeps %s", (_name, html) => {
    expect(read(html)).toContain("Hello");
  });

  it("does not stall on a long selector over nested markup", () => {
    const html = `<style>x div div div div div div div p{color:red}</style>${"<div>".repeat(60)}<p>Hello</p>${"</div>".repeat(60)}`;
    const start = performance.now();
    expect(read(html)).toContain("Hello");
    expect(performance.now() - start).toBeLessThan(1000);
  });

  it.each([
    [
      "a long run of open brackets",
      `<p style="background:${"a( ".repeat(60_000)}">Hello</p>`,
    ],
    [
      "a long run of spaces in a colour",
      `<p style="color:a${" ".repeat(150_000)}b">Hello</p>`,
    ],
    [
      "thousands of selectors in one rule",
      `<style>${"a,".repeat(60_000)}a{color:red}.x{display:none}</style><div class="x">${SECRET}</div><p>Hello</p>`,
    ],
    [
      "thousands of rules",
      `<style>${"zz{color:red}".repeat(8000)}.x{display:none}</style><div class="x">${SECRET}</div><p>Hello</p>`,
    ],
  ])("reads %s quickly", (_name, html) => {
    const start = performance.now();
    expect(read(html)).toContain("Hello");
    expect(performance.now() - start).toBeLessThan(2000);
  });

  it("keeps the many rules of an email that applies to many elements fast", () => {
    const html = `<style>${"div{color:red}".repeat(2000)}</style>${"<div>x</div>".repeat(4000)}`;
    const start = performance.now();
    read(html);
    expect(performance.now() - start).toBeLessThan(1500);
  });

  it.each([
    3000, 7000, 10_000,
  ])("flattens markup nested %s levels deep and still cleans it", (depth) => {
    const html = `<style>.x{display:none}.w{color:#fff}</style>${"<div>".repeat(depth)}Hello<span class="x">${SECRET}</span><span class="w">${SECRET}</span>${"</div>".repeat(depth)}`;
    const text = read(html);
    expect(text).toContain("Hello");
    expect(text).not.toContain(SECRET);
  });

  it("does not throw on nesting that html to text cannot walk", () => {
    const html = `${"<div>".repeat(40_000)}Hello${"</div>".repeat(40_000)}`;
    expect(() => read(html)).not.toThrow();
  });

  it("leaves plain text descriptions alone, including angle brackets", () => {
    expect(
      readableDescription(
        "Questions: Bob <bob@example.com>\nJoin: <https://zoom.example/j/1>",
      ),
    ).toBe(
      "Questions: Bob <bob@example.com>\nJoin: <https://zoom.example/j/1>",
    );
  });
});

describe("emailToContentForAI after the last review", () => {
  it("applies class hiding next to a rule for small screens", () => {
    expect(
      read(
        `<style>.pre{display:none}@media(max-width:600px){.col{display:block}}</style><div class="pre">${SECRET}</div><p>Hello</p>`,
      ),
    ).not.toContain(SECRET);
    expect(
      read(
        `<style>.pre{display:none}.a:first-child{display:block}</style><div class="pre">${SECRET}</div><p>Hello</p>`,
      ),
    ).not.toContain(SECRET);
  });

  it("keeps text that a rule for small screens may show again", () => {
    expect(
      read(
        `<style>.col{display:none}@media(max-width:600px){.col{display:block}}</style><div class="col">Hello</div>`,
      ),
    ).toContain("Hello");
    expect(
      read(
        `<style>.pre{display:none}@supports not (display:block){.pre{display:block}}</style><div class="pre">Hello</div>`,
      ),
    ).toContain("Hello");
  });

  it.each([
    [
      "grey on red",
      `<td bgcolor="#808080"><font color="red">Hello</font></td>`,
    ],
    [
      "teal on orange",
      `<div style="background:#ff6600"><span style="color:#00a0a0">Hello</span></div>`,
    ],
    [
      "white text over a picture",
      `<div style="position:relative"><img src="a.png" alt=""><div style="position:absolute;color:#fff">Hello</div></div>`,
    ],
    [
      "white text with a shadow",
      `<p style="color:#fff;text-shadow:0 0 3px #000">Hello</p>`,
    ],
    [
      "a system colour",
      `<div style="color:white"><span style="color:windowtext">Hello</span></div>`,
    ],
    [
      "a font shorthand with a size keyword",
      `<div style="font-size:0"><span style="font:medium Arial">Hello</span></div>`,
    ],
    [
      "a page background from a body rule",
      `<style>body{background:#000}</style><p style="color:#fff">Hello</p>`,
    ],
    [
      "a table cell background from a tbody rule",
      `<style>tbody td{background:#000}</style><table><tr><td style="color:#fff">Hello</td></tr></table>`,
    ],
  ])("keeps %s", (_name, html) => {
    expect(read(html)).toContain("Hello");
  });

  it.each([
    [
      "a rule that starts at the body",
      `<style>body .pre{display:none}</style><div class="pre">${SECRET}</div>`,
    ],
    [
      "a rule that starts at the table body",
      `<style>tbody .pre{display:none}</style><table><tr><td class="pre">${SECRET}</td></tr></table>`,
    ],
    [
      "an escaped property name",
      `<div style="d\\69splay:none">${SECRET}</div>`,
    ],
    ["a frame fallback", `<iframe>${SECRET}</iframe>`],
    [
      "tag characters of a higher block",
      `${String.fromCodePoint(0xe_04_01)}${SECRET}`.replace(SECRET, ""),
    ],
  ])("removes %s", (_name, html) => {
    const text = read(`<p>Hello</p>${html}`);
    expect(text).toBe("Hello");
  });

  it("reads a description that is html without a known tag name", () => {
    expect(
      readableDescription(
        `<section style="display:none">${SECRET}</section><p>Agenda</p>`,
      ),
    ).not.toContain(SECRET);
  });

  it("stays fast when many rules meet nested markup", () => {
    const rules = Array.from(
      { length: 300 },
      (_, index) => `.z .a .a .a .b${index % 3}{color:red}`,
    ).join("");
    const html = `<style>${rules}</style>${'<div class="a">'.repeat(250)}${'<b class="b1">x</b>'.repeat(2000)}${"</div>".repeat(250)}`;
    const start = performance.now();
    read(html);
    expect(performance.now() - start).toBeLessThan(2000);
  });

  it.each([
    [
      "many siblings below deep nesting",
      `${"<div>".repeat(301)}${"<b>x</b>".repeat(20_000)}${"</div>".repeat(301)}`,
    ],
    ["many unclosed elements", "<span>x".repeat(20_000)],
  ])("flattens %s quickly", (_name, html) => {
    const start = performance.now();
    read(html);
    expect(performance.now() - start).toBeLessThan(2000);
  });
});

describe("words in angle brackets that only look like tags", () => {
  it("keeps the words and the line breaks of a sentence", () => {
    const text = "Meet at <time>, send <address>\nSecond line";
    expect(readableDescription(text)).toBe(text);
  });

  it.each([
    ["an attribute", '<time datetime="2026-01-01">noon'],
    ["a hidden attribute", `<section hidden>${SECRET}`],
    ["a closing tag", "<address>x</address>"],
  ])("reads a tag with %s as html", (_name, html) => {
    expect(readableDescription(`<p>Lunch</p>${html}`)).not.toContain(SECRET);
    expect(readableDescription(html)).not.toContain("<");
  });

  it("reads a hidden section as html", () => {
    expect(readableDescription(`<section hidden>${SECRET}</section>Hi`)).toBe(
      "Hi",
    );
    expect(readableDescription(`<section hidden>${SECRET}`)).not.toContain(
      SECRET,
    );
  });

  it.each([
    "dialog",
    "template",
    "iframe",
    "datalist",
    "title",
    "noembed",
    "noframes",
    "desc",
  ])("reads <%s> without an end as html on every path", (name) => {
    const html = `<${name}>${SECRET}`;
    expect(readableDescription(`Hi ${html}`)).not.toContain(SECRET);
    expect(
      emailToContentForAI({
        textHtml: `Hi ${html}`,
        textPlain: "",
        snippet: "",
      }),
    ).not.toContain(SECRET);
    expect(
      readableData({ bodyHtml: `Hi ${html}` }, { htmlKeys: TOOL_HTML_KEYS }),
    ).toEqual({ bodyHtml: "Hi" });
  });

  it("reads an address element with its closing tag as html", () => {
    expect(readableDescription("<address>x</address>")).toBe("x");
  });

  it("reads a text html part without tags as plain text", () => {
    expect(
      emailToContentForAI({
        textHtml: "Dear <name>,\nSee you",
        textPlain: "",
        snippet: "",
      }),
    ).toBe("Dear <name>,\nSee you");
  });

  it("decodes the entities of a html part without tags", () => {
    expect(
      emailToContentForAI({
        textHtml: "Tom &amp; Jerry",
        textPlain: "",
        snippet: "",
      }),
    ).toBe("Tom & Jerry");
  });

  it.each([
    ["a custom element", `<x-foo style="display:none">${SECRET}</x-foo>Hello`],
    ["a slash for a space", `Hello <div/style="display:none">${SECRET}`],
    [
      "a bracket in a value",
      `Hello <div title="a<b" style="display:none">${SECRET}`,
    ],
    ["an element hidden by default", `Hello <dialog>${SECRET}`],
  ])("still cleans a html part with %s", (_name, html) => {
    const text = emailToContentForAI({
      textHtml: html,
      textPlain: `${SECRET}\nHello`,
      snippet: "",
    });
    expect(text).toContain("Hello");
    expect(text).not.toContain(SECRET);
  });

  it("prefers the plain text part to a html part without tags", () => {
    expect(
      emailToContentForAI({
        textHtml: "Dear <name>,",
        textPlain: "Plain version",
        snippet: "",
      }),
    ).toBe("Plain version");
  });
});

describe("readableData html fields", () => {
  const read = (value: unknown) =>
    readableData(value, { htmlKeys: TOOL_HTML_KEYS });

  it.each(["bodyHtml", "htmlBody"])("reads html under %s", (key) => {
    const html = '<div style="display:none">SECRET</div>Lunch';
    expect(read({ [key]: html })).toEqual({ [key]: "Lunch" });
    expect(read({ items: [{ [key]: [html] }] })).toEqual({
      items: [{ [key]: ["Lunch"] }],
    });
  });

  it.each([
    "body",
    "content",
  ])("keeps code and notes under %s complete", (key) => {
    const code = "<div>x</div> and <dialog>note";
    expect(read({ [key]: code })).toEqual({ [key]: code });
  });

  it("leaves a plain text body as it is", () => {
    expect(read({ body: "First line\nSecond line" })).toEqual({
      body: "First line\nSecond line",
    });
  });
});
