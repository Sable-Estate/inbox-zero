import { describe, expect, it, vi } from "vitest";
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

describe("an uncertain colour rule counts only where it can apply", () => {
  it("D: a rule for another element leaves the colour check on", () => {
    const html = `<style>@media (min-width:1px){i{color:red}}</style><body><span style="color:#fff">${SECRET}</span>`;
    expect(read(html)).not.toContain(SECRET);
  });

  it("keeps text under the element such a rule names", () => {
    const html = `<style>@media (min-width:1px){i{color:red}}</style><p>Hello</p><i style="color:#fff">Kept</i><b><i style="color:#fff">Kept too</i></b>`;
    const text = read(html);
    expect(text).toContain("Kept");
    expect(text).toContain("Kept too");
  });

  it("keeps text inside a parent that such a rule names", () => {
    const html = `<style>@media (min-width:1px){.box{color:red}}</style><p>Hello</p><div class="box"><span style="color:#fff">Kept</span></div>`;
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
    ["an unclosed comment", `<p>Hello</p><!--${"x".repeat(2_000_000)}`],
    ["an unclosed style", `<p>Hello</p><style>${distinctRules("p", 100_000)}`],
    ["one text of 2 MB", `<p>${"word ".repeat(400_000)}</p>`],
    ["a 2 MB newsletter", newsletter(2_000_000)],
  ])("reads a mail of 2 MB with %s quickly", (_name, html) => {
    const start = performance.now();
    const text = read(html);
    expect(performance.now() - start).toBeLessThan(900);
    expect(text).not.toContain(SECRET);
  });
});
