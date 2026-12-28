import { describe, expect, it, vi } from "vitest";
import { fastestCpuTimesMs } from "@/__tests__/helpers/cpu-time";
import {
  emailToContentForAI,
  readableData,
  readableDescription,
  readablePreview,
} from "./content-sanitizer";
import { readableText } from "./readable-text";

vi.mock("server-only", () => ({}));

const SECRET = "SECRETWORDS";

function read(html: string, textPlain = "") {
  return emailToContentForAI(
    { textHtml: html, textPlain, snippet: "" },
    { maxLength: 0 },
  );
}

function distinctRules(selector: string, count: number) {
  return Array.from(
    { length: count },
    (_, index) => `${selector}{color:#${(index + 0x10_00_00).toString(16)}}`,
  ).join("");
}

describe("text that only looks like html stays as written", () => {
  it("keeps angle brackets and line breaks letter for letter", () => {
    const text = "Dear <name>, meet me at <TBD>\nsecond line\n\nthird line";
    expect(readableDescription(text)).toBe(text);
  });

  it("reads text with a real tag as html", () => {
    expect(readableDescription("<p>Lunch</p><p>at noon</p>")).toContain(
      "Lunch",
    );
    expect(readableDescription("<p>Lunch</p>")).not.toContain("<p>");
  });
});

describe("the plain text part counts when the html part has nothing left", () => {
  it("uses the visible plain text", () => {
    expect(
      read(`<div style="display:none">${SECRET}</div>`, "Visible plain words"),
    ).toBe("Visible plain words");
  });

  it("does not bring back the text the html part hides", () => {
    expect(read(`<div style="display:none">${SECRET}</div>`, SECRET)).toBe("");
  });
});

describe("zero-width characters between words", () => {
  it("keeps words apart where the character separates them", () => {
    expect(readableText("Hello\u200Bworld")).toBe("Hello world");
    expect(readableText("Hello,\u200Bworld")).toBe("Hello, world");
  });

  it("does not open a gap inside an address", () => {
    expect(readableText("https://example.com/\u200Bpath")).toBe(
      "https://example.com/path",
    );
    expect(readableText("john@\u200Bexample.com")).toBe("john@example.com");
  });

  it("does not open a gap inside an address in a tag", () => {
    expect(read("<a>https://example.com/\u200B</a><b>path</b>")).not.toContain(
      "/ path",
    );
    expect(readableText("billing\u200Bteam@example.com")).toBe(
      "billingteam@example.com",
    );
  });

  it("keeps words in separate tags apart", () => {
    expect(read("<b>Hello</b>\u200B<b>world</b>")).toBe("Hello world");
  });

  it("keeps a word whole when the character sits inside it", () => {
    expect(readableText("Hel\u200Blo")).toBe("Hello");
    expect(readableText("你好\u200B世界")).toBe("你好世界");
  });
});

describe("a limit leaves out one rule, not the whole sheet", () => {
  it("A: blocks nested too deep", () => {
    const html = `<style>@media screen{@media screen{@media screen{@media screen{p{}}}}} .x{display:none}</style><p>Hello</p><div class="x">${SECRET}</div>`;
    const text = read(html);
    expect(text).not.toContain(SECRET);
    expect(text).toContain("Hello");
  });

  it("B: more rules than the limit", () => {
    const html = `<style>${distinctRules("p", 5001)}.x{display:none}</style><p>Hello</p><div class="x">${SECRET}</div>`;
    expect(read(html)).not.toContain(SECRET);
  });

  it("C: many rules that need many comparisons", () => {
    const html = `<style>${distinctRules("div p", 5000)}.x{display:none}</style><div>${"<p>Hello</p>".repeat(1500)}</div><div class="x">${SECRET}</div>`;
    const text = read(html);
    expect(text).not.toContain(SECRET);
    expect(text).toContain("Hello");
  });

  it("C: an id and an inline style are still decided after the budget is used", () => {
    const html = `<style>${distinctRules("div p", 5000)}#h{display:none}</style><div>${"<p>Hello</p>".repeat(1500)}</div><div id="h">${SECRET}</div><div style="display:none">${SECRET}</div>`;
    expect(read(html)).not.toContain(SECRET);
  });

  it("a rule that cannot be read leaves the others alone", () => {
    const html = `<style>p:is(.a,.b)>b{display:block} .x{display:none}</style><p>Hello</p><div class="x">${SECRET}</div>`;
    expect(read(html)).not.toContain(SECRET);
  });

  it("a hiding rule that comes late still counts when rules that only colour fill the limit", () => {
    const html = `<style>${distinctRules("p", 6000)}</style><style>.x{display:none}</style><p>Hello</p><div class="x">${SECRET}</div>`;
    expect(read(html)).not.toContain(SECRET);
  });

  it("E: a width query no screen meets does not show the element again", () => {
    const html = `<style>.x{display:none}@media (max-width:1px){.x{display:block}}</style><p>Hello</p><div class="x">${SECRET}</div>`;
    expect(read(html)).not.toContain(SECRET);
  });
});

describe("rules that are left out do not undo the rules that hide", () => {
  it.each([
    [
      "a later rule that hides too",
      ".x{display:none}@media (max-width:600px){.x{display:none!important}}",
    ],
    ["a sibling selector", ".x{display:none}p+.x{display:none}"],
    [
      "a rule for another element",
      ".x{display:none}@media (max-width:600px){div.stack{display:block}}",
    ],
    [
      "an attribute selector",
      `.x{display:none}@media (max-width:600px){td[class*="col"]{display:block}}`,
    ],
    [
      "the same rule inside a block nested too deep",
      ".x{display:none}@media screen{@media screen{@media screen{@media screen{.x{display:none}}}}}",
    ],
  ])("%s", (_name, css) => {
    const html = `<style>${css}</style><p>Hello</p><div class="x">${SECRET}</div>`;
    expect(read(html)).not.toContain(SECRET);
  });

  it("counts rules that hide before rules that do not", () => {
    const widths = Array.from(
      { length: 5001 },
      (_, index) => `p{width:${index + 1}px}`,
    ).join("");
    const html = `<style>${widths}.x{display:none}</style><p>Hello</p><div class="x">${SECRET}</div>`;
    expect(read(html)).not.toContain(SECRET);
  });

  it("B: still decides a class after a thousand paragraphs", () => {
    const html = `<style>${distinctRules("p", 5001)}.x{display:none}#y{display:none}</style>${"<p>Hello</p>".repeat(1000)}<div class="x">${SECRET}</div><div id="y">${SECRET}</div>`;
    expect(read(html)).not.toContain(SECRET);
  });
});

describe("a rule that may not apply is tried against the element it names", () => {
  it.each([
    [
      "an attribute selector for another tag",
      `div[class*="col"]{display:block}`,
    ],
    ["an attribute selector for any tag", `[class*="mobile"]{display:block}`],
    ["a rule for a plain tag", "td{display:block;width:100%}", "td"],
    ["a sibling that does not exist", ".nope+.x{display:block}"],
    ["an attribute that no element has", `[data-nope^="z"]{display:block}`],
  ])("%s", (_name, show, tag = "div") => {
    const html = `<style>.x{display:none}@media (max-width:600px){${show}}</style><p>Hello</p><${tag} class="x">${SECRET}</${tag}>`;
    expect(read(html)).not.toContain(SECRET);
  });

  it("an important hiding rule stays hidden", () => {
    const html = `<style>.x{display:none!important}@media (max-width:600px){.x{display:block}}</style><p>Hello</p><div class="x">${SECRET}</div>`;
    expect(read(html)).not.toContain(SECRET);
  });

  it("a later plain rule hides again", () => {
    const html = `<style>@media (max-width:600px){.x{display:block}}.x{display:none}</style><p>Hello</p><div class="x">${SECRET}</div>`;
    expect(read(html)).not.toContain(SECRET);
  });

  it("keeps the element that the rule can show", () => {
    const html = `<style>.x{display:none}@media (max-width:600px){div.x{display:block}}</style><div class="x">Visible</div>`;
    expect(read(html)).toContain("Visible");
  });
});

describe("media queries", () => {
  it.each([
    "@media print and (min-width:1px)",
    "@media not all",
    "@media (max-width:0)",
    "@media (width<=1px)",
    "@media tty",
    "@supports (display:foo)",
  ])("%s does not show the element again", (query) => {
    const html = `<style>.x{display:none}${query}{.x{display:block}}</style><p>Hello</p><div class="x">${SECRET}</div>`;
    expect(read(html)).not.toContain(SECRET);
  });

  it("a query that every screen meets hides", () => {
    const html = `<style>@media (min-width:1px){.x{display:none}}</style><p>Hello</p><div class="x">${SECRET}</div>`;
    expect(read(html)).not.toContain(SECRET);
  });

  it("a rule in an unknown feature query does not hide visible text", () => {
    expect(
      read(
        "<style>@supports (display:foo){p{display:none}}</style><p>Visible</p>",
      ),
    ).toBe("Visible");
  });
});

describe("limits count by kind of rule", () => {
  it.each([
    [
      "rules about size",
      `${Array.from({ length: 4999 }, (_, index) => `p{width:${index + 1}px}`).join("")}.x{display:none}`,
    ],
    [
      "rules that show",
      `${Array.from({ length: 5001 }, (_, index) => `p{display:block;width:${index + 1}px}`).join("")}.x{display:none}`,
    ],
    [
      "a size of 0",
      `${Array.from({ length: 5001 }, (_, index) => `p{width:${index + 1}px}`).join("")}.x{font-size:0}`,
    ],
  ])("%s do not use up what the hiding rule needs", (_name, css) => {
    const html = `<style>${css}</style>${"<p>Hello</p>".repeat(700)}<div class="x">${SECRET}</div>`;
    expect(read(html)).not.toContain(SECRET);
  });

  it("an inline style that is long still hides", () => {
    const html = `<div style="${"color:red;".repeat(2100)}display:none">${SECRET}</div><p>Hello</p>`;
    expect(read(html)).not.toContain(SECRET);
  });

  it("a rule with many parents in between still hides", () => {
    const html = `<style>.a .x{display:none}</style><div class="a">${"<div>".repeat(205)}<p class="x">${SECRET}</p>${"</div>".repeat(205)}</div><p>Hello</p>`;
    expect(read(html)).not.toContain(SECRET);
  });
});

describe("colour rules that cannot match", () => {
  it.each([
    [":link{color:red}"],
    [`[data-nope^="z"]{color:red}`],
    [`@media (max-width:600px){[class*="btn"]{color:red}}`],
    ["@media (max-width:600px){.nope span{color:red}}"],
  ])("%s leaves the colour check on", (css) => {
    const html = `<style>${css}</style><p>Hello</p><span style="color:#fff">${SECRET}</span>`;
    expect(read(html)).not.toContain(SECRET);
  });
});

describe("media queries that are inverted, broken or true", () => {
  it("a query with not and a condition is not never true", () => {
    const html = `<style>.x{display:none}@media not all and (max-width:479px){.x{display:block!important}}</style><div class="x">Visible</div>`;
    expect(read(html)).toContain("Visible");
  });

  it("an inverted query that always holds hides", () => {
    const html = `<style>@media not all and (max-width:1px){.x{display:none}}</style><p>Hello</p><div class="x">${SECRET}</div>`;
    expect(read(html)).not.toContain(SECRET);
  });

  it.each([
    "@media only screen and max-width:600px",
    "@media (max-width:600px",
    "@media screen and",
  ])("a broken query %s does not hide visible text", (query) => {
    const html = `<style>${query}{.x{display:none}}</style><div class="x">Visible</div>`;
    expect(read(html)).toContain("Visible");
  });

  it("a feature test the browser meets hides", () => {
    const html = `<style>@supports (display:grid){.x{display:none}}</style><p>Hello</p><div class="x">${SECRET}</div>`;
    expect(read(html)).not.toContain(SECRET);
  });
});

describe("a rule that may not apply can restore more than display", () => {
  it.each([
    [
      "a height",
      ".x{display:none;max-height:0;overflow:hidden}@media (min-width:600px){.x{display:block!important;max-height:none!important}}",
    ],
    [
      "a font size",
      ".x{font-size:0}@media (min-width:600px){.x{font-size:16px!important}}",
    ],
  ])("%s", (_name, css) => {
    const html = `<style>${css}</style><div class="x">Visible</div>`;
    expect(read(html)).toContain("Visible");
  });
});

describe("the page rules of html without a body tag", () => {
  it("compares the colours the rule sets", () => {
    const html = `<style>body{color:#333}</style><p>Lunch</p><span style="color:#fff">${SECRET}</span>`;
    expect(read(html)).not.toContain(SECRET);
    expect(read(html)).toContain("Lunch");
  });
});

describe("rules for a class are counted apart from rules for a tag", () => {
  it("decides a class after many rules with attributes", () => {
    const rules = Array.from(
      { length: 4500 },
      (_, index) => `p[data-a${index}]{display:none}`,
    ).join("");
    const html = `<style>${rules}.x{display:none}</style>${"<p>Hello</p>".repeat(600)}<div class="x">${SECRET}</div>`;
    expect(read(html)).not.toContain(SECRET);
  });
});

describe("the plain text line that repeats one hidden word", () => {
  it("keeps a visible line that holds a short hidden word", () => {
    expect(
      read("<div hidden>News</div>", "Good news Anna, meeting moved to 3pm"),
    ).toBe("Good news Anna, meeting moved to 3pm");
  });
});

describe("a preview with a style written inside a comment", () => {
  it("uses the rules of a style that is wrapped in a comment", () => {
    const html = `<style><!-- .x{display:none} --></style><div class="x">${SECRET} hidden preheader</div><p>Hello</p>${"<p>filler</p>".repeat(4000)}`;
    expect(
      readablePreview({
        textHtml: html,
        textPlain: "",
        snippet: `${SECRET} hidden preheader Hello`,
      }),
    ).toBe("Hello");
  });
});

describe("small mails that are built to be slow", () => {
  const slow = 1500;
  it.each([
    [
      "a feature test with spaces",
      `<style>@supports (a:${" ".repeat(4000)}b{.x{color:red}}</style>`,
    ],
    ["many unclosed comments", "<!--".repeat(100_000)],
    ["many unclosed styles", "<style ".repeat(100_000)],
    [
      "many brackets in a selector",
      `<style>${"[".repeat(100_000)}{color:red}</style>`,
    ],
    [
      "a long word before a zero-width space",
      `<p>${"a".repeat(100_000)}\u200B<b>b</b></p>`,
    ],
    [
      "no braces in a nested query",
      `<style>@media screen{@media screen{@media screen{@media screen{${"x ".repeat(50_000)}}}}}</style>`,
    ],
    ["many comment openers in css", `<style>${"/*".repeat(100_000)}</style>`],
  ])("reads %s quickly", (_name, html) => {
    const start = performance.now();
    read(html);
    readablePreview({ textHtml: html, textPlain: "", snippet: "x" });
    expect(performance.now() - start).toBeLessThan(slow);
  });

  it("reads rules with attribute tests on long values quickly", () => {
    const rules = Array.from(
      { length: 300 },
      (_, index) => `div[title~=a${index}] i{display:none}`,
    ).join("");
    const html = `<style>${rules}</style><div title="${"b ".repeat(25_000)}">${"<i>x</i>".repeat(100)}</div>`;
    const start = performance.now();
    read(html);
    expect(performance.now() - start).toBeLessThan(slow);
  });

  it("reads sibling rules with many comments in between quickly", () => {
    const rules = Array.from(
      { length: 300 },
      (_, index) => `b.y${index} + p i{display:none}`,
    ).join("");
    const html = `<style>${rules}</style><b class="y1"></b>${"<!---->".repeat(20_000)}<p><i>x</i></p>`;
    const start = performance.now();
    read(html);
    expect(performance.now() - start).toBeLessThan(slow);
  });
});

describe("class names written with escapes", () => {
  it("applies a rule for an escaped class", () => {
    const html = `<style>.hidden{display:none}.sm\\:block{display:block}.sm\\:none{display:none}</style><div class="sm:none">${SECRET}</div><div class="hidden sm:block">Visible</div>`;
    const text = read(html);
    expect(text).not.toContain(SECRET);
    expect(text).toContain("Visible");
  });

  it("keeps text on a background that an escaped class paints", () => {
    const html = `<style>@media (min-width:1px){.md\\:bg{background:#000}}</style><div class="md:bg" style="color:#fff">Visible</div>`;
    expect(read(html)).toContain("Visible");
  });
});

describe("colour rules for elements the markup leaves out", () => {
  it("keeps white text when a conditional rule paints the page", () => {
    const html = `<style>@media (prefers-color-scheme:dark){body{background:#000}}</style><p style="color:#fff">Visible</p>`;
    expect(read(html)).toContain("Visible");
  });

  it("keeps the colour check on for a rule with a pseudo-class function", () => {
    const html = `<style>p:nth-child(2){color:red}</style><p>Hello</p><div style="color:#fff">${SECRET}</div>`;
    expect(read(html)).not.toContain(SECRET);
  });

  it("keeps button text under a link rule", () => {
    const html = `<style>a{color:#fff}a:link{background:#06c}</style><a href="https://example.com/">Visible</a>`;
    expect(read(html)).toContain("Visible");
  });
});

describe("a preview", () => {
  it.each([
    ["a comment", `<!--${"x".repeat(40_000)}-->`],
    ["a script", `<script>${"x".repeat(40_000)}</script>`],
    [
      "an image in the page",
      `<img src="data:image/png;base64,${"A".repeat(40_000)}">`,
    ],
  ])("drops a hidden preheader behind %s", (_name, before) => {
    const html = `${before}<div style="display:none">${SECRET} hidden preheader</div><p>Hello</p>`;
    expect(
      readablePreview({
        textHtml: html,
        textPlain: "",
        snippet: `${SECRET} hidden preheader Hello`,
      }),
    ).toBe("Hello");
  });

  it("does not use a style that sits in a comment", () => {
    const html = `<!--[if mso]><style>.x{display:none}</style><![endif]--><p class="x">Visible words of the mail</p>${"<p>filler</p>".repeat(4000)}`;
    expect(
      readablePreview({
        textHtml: html,
        textPlain: "",
        snippet: "Visible words of the mail",
      }),
    ).toBe("Visible words of the mail");
  });

  it("drops a hidden preheader behind a large style block", () => {
    const html = `<style>${"td.a{color:#333}".repeat(3000)}</style><div style="display:none">${SECRET} hidden preheader</div><p>Hello</p>`;
    expect(
      readablePreview({
        textHtml: html,
        textPlain: "",
        snippet: `${SECRET} hidden preheader Hello`,
      }),
    ).toBe("Hello");
  });
});

describe("the plain text part after a hidden html part", () => {
  it.each([
    ["a long text", "word ".repeat(120).trim()],
    ["a very long text", "another word ".repeat(400).trim()],
    ["a short text", "PIN 42"],
  ])("does not bring back %s", (_name, hidden) => {
    expect(read(`<div hidden>${hidden}</div>`, `${hidden}\nVisible end`)).toBe(
      "Visible end",
    );
  });

  it("does not bring back a hidden line that has a link written after it", () => {
    expect(
      read(
        "<div hidden>Click here</div>",
        "Click here <https://example.com/a>\nVisible end",
      ),
    ).toBe("Visible end");
  });

  it("does not bring back a line that repeats the hidden text", () => {
    expect(
      read(
        `<div hidden>${SECRET} is the code</div>`,
        `* ${SECRET} is the code (hidden)\nVisible end`,
      ),
    ).toBe("Visible end");
  });

  it("uses the plain text when only an image placeholder is left", () => {
    expect(
      emailToContentForAI(
        {
          textHtml: `<img src="https://example.com/p.gif" width="1" height="1">`,
          textPlain: "Visible",
          snippet: "",
        },
        { includeImageAltText: true },
      ),
    ).toBe("Visible");
  });

  it("keeps the line breaks of the visible text", () => {
    expect(
      read(`<div hidden>${SECRET}</div>`, `${SECRET}\nline one\nline two`),
    ).toBe("line one\nline two");
  });
});

describe("tags html knows", () => {
  it("reads an old tag as html", () => {
    expect(
      readableDescription(`<nobr style="display:none">${SECRET}</nobr>Lunch`),
    ).toBe("Lunch");
  });
});

describe("an uncertain colour rule counts only where it can apply", () => {
  it("D: a rule for another element leaves the colour check on", () => {
    const html = `<style>@media (min-width:1px){i{color:red}}</style><body><span style="color:#fff">${SECRET}</span>`;
    expect(read(html)).not.toContain(SECRET);
  });

  it("keeps text under the element such a rule names", () => {
    const html = `<style>@media (prefers-color-scheme:dark){i{color:red}}</style><p>Hello</p><i style="color:#fff">Kept</i><b><i style="color:#fff">Kept too</i></b>`;
    const text = read(html);
    expect(text).toContain("Kept");
    expect(text).toContain("Kept too");
  });

  it("keeps text inside a parent that such a rule names", () => {
    const html = `<style>@media (prefers-color-scheme:dark){.box{color:red}}</style><p>Hello</p><div class="box"><span style="color:#fff">Kept</span></div>`;
    expect(read(html)).toContain("Kept");
  });
});

describe("calendar descriptions and html from other tools", () => {
  it("F: a description is read as the text a reader sees", () => {
    const description = `<div style="display:none">${SECRET}</div>Lunch at noon`;
    const result = readableData(
      { events: [{ title: "Lunch", description }] },
      { htmlKeys: ["description"] },
    );
    expect(JSON.stringify(result)).not.toContain(SECRET);
    expect(result.events[0].description).toBe("Lunch at noon");
  });

  it("a list under an html key is read as html too", () => {
    const result = readableData(
      { description: [`<p hidden>${SECRET}</p>Shown`] },
      { htmlKeys: ["description"] },
    );
    expect(result.description).toEqual(["Shown"]);
  });

  it("html from another tool is read the same way", () => {
    const result = readableData(
      { page: { html: `<p hidden>${SECRET}</p><p>Shown</p>` } },
      { htmlKeys: ["html"] },
    );
    expect(result.page.html).toBe("Shown");
  });
});

describe("time", () => {
  const newsletter = (size: number) => {
    const style = `<style>${"td.a{color:#333}.b{font-size:14px}".repeat(100)}.hide{display:none}</style>`;
    const row = `<tr><td class="a" style="padding:4px;color:#222"><span class="b">Newsletter line of text with a <a href="https://example.com/x">link</a></span></td></tr>`;
    return `${style}<table>${row.repeat(Math.ceil(size / row.length))}</table><div class="hide">${SECRET}</div>`;
  };

  it("reads fifty previews of 200 KB newsletters quickly", () => {
    const html = newsletter(200_000);
    const start = performance.now();
    for (let index = 0; index < 50; index++) {
      readablePreview({
        textHtml: html,
        snippet: "Newsletter line of text with a link",
        textPlain: "",
      });
    }
    expect(performance.now() - start).toBeLessThan(3000);
  });

  it.each([
    [
      "an unclosed comment",
      (size: number) => `<p>Hello</p><!--${"x".repeat(size)}`,
    ],
    [
      "an unclosed style",
      (size: number) => `<p>Hello</p><style>${distinctRules("p", size / 16)}`,
    ],
    [
      "one text of 2 MB",
      (size: number) => `<p>${"word ".repeat(size / 5)}</p>`,
    ],
    ["a 2 MB newsletter", newsletter],
  ])(
    "reads a mail of 2 MB with %s in linear time",
    (_name, make) => {
      const full = make(2_000_000);
      const quarter = make(500_000);
      expect(full.length).toBeGreaterThan(1_900_000);
      expect(read(full)).not.toContain(SECRET);

      const [fullTime, quarterTime] = fastestCpuTimesMs([
        () => read(full),
        () => read(quarter),
      ]);
      // Four times the input takes four times as long when the work is linear
      // and sixteen times when it is quadratic.
      expect(fullTime / quarterTime).toBeLessThan(8);
    },
    60_000,
  );
});
