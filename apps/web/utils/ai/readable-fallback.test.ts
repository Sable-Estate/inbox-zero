import { describe, expect, it, vi } from "vitest";
import { emailToContentForAI } from "./content-sanitizer";

vi.mock("server-only", () => ({}));
vi.mock("@/utils/ai/hidden-html", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/utils/ai/hidden-html")>()),
  removeHiddenHtml: () => {
    throw new Error("cannot read");
  },
}));

describe("the rough reading of html", () => {
  it("keeps text whose attributes only mention hidden", () => {
    const text = emailToContentForAI({
      textHtml: `<p style="overflow: hidden">Clipped</p><p title="a hidden gem">Gem</p><p hidden>Gone</p>`,
      textPlain: "",
      snippet: "",
    });
    expect(text).toContain("Clipped");
    expect(text).toContain("Gem");
    expect(text).not.toContain("Gone");
  });

  it("drops text with a size or opacity of a real zero", () => {
    const text = emailToContentForAI({
      textHtml: [
        `<p style="font-size:0.9em">Small</p>`,
        `<p style="opacity:0.5">Half</p>`,
        `<p style="font-size:0">ZeroSize</p>`,
        `<p style="font-size:0.0">ZeroPoint</p>`,
        `<p style="font-size:0px">ZeroPixel</p>`,
        `<p style="opacity:0%">ZeroPercent</p>`,
        `<p style="opacity:0">ZeroOpacity</p>`,
        `<p style="font-size:0em">ZeroEm</p>`,
      ].join(""),
      textPlain: "",
      snippet: "",
    });
    expect(text).toContain("Small");
    expect(text).toContain("Half");
    expect(text).not.toMatch(/Zero/);
  });

  it.each([
    ["title", "<title>SECRETWORDS</title>"],
    ["noframes", "<noframes>SECRETWORDS</noframes>"],
    ["noembed", "<noembed>SECRETWORDS</noembed>"],
    ["datalist", "<datalist><option>SECRETWORDS</option></datalist>"],
    ["iframe", "<iframe>SECRETWORDS</iframe>"],
    ["desc", "<svg><desc>SECRETWORDS</desc></svg>"],
    ["noscript", "<noscript>SECRETWORDS</noscript>"],
    ["rp", "<ruby>x<rp>SECRETWORDS</rp></ruby>"],
    ["dialog without open", "<dialog><p>SECRETWORDS</p></dialog>"],
    ["script without an end", "<script>SECRETWORDS"],
    ["template without an end", "<template><p>SECRETWORDS"],
  ])("takes out an element a browser does not show: %s", (_name, hidden) => {
    const text = emailToContentForAI({
      textHtml: `<p>Hello</p>${hidden}`,
      textPlain: "",
      snippet: "",
    });
    expect(text).toContain("Hello");
    expect(text).not.toContain("SECRETWORDS");
  });

  it.each([
    [
      "a head without its end",
      "<html><head><title>T</title><body><p>Shown</p></body></html>",
    ],
    [
      "a ruby parenthesis without its end",
      "<ruby>x<rp>(<rt>y<rp>)</ruby><p>Shown</p>",
    ],
    ["a self-closing title in a picture", "<svg><title/></svg><p>Shown</p>"],
    [
      "a dialog whose class says open",
      `<dialog class="modal open">Gone</dialog><p>Shown</p>`,
    ],
  ])("keeps what follows %s", (name, html) => {
    const text = emailToContentForAI({
      textHtml: html,
      textPlain: "",
      snippet: "",
    });
    expect(text).toContain("Shown");
    if (name.startsWith("a dialog")) expect(text).not.toContain("Gone");
  });

  it("keeps the text of a dialog that is open and of what follows an element with an end", () => {
    const text = emailToContentForAI({
      textHtml:
        "<dialog open><p>Shown</p></dialog><script>x</script><p>After</p>",
      textPlain: "",
      snippet: "",
    });
    expect(text).toContain("Shown");
    expect(text).toContain("After");
  });

  it.each([
    "<noscript/>",
    "<title/>",
    "<head/>",
    "<rp/>",
    "<style/>",
    "<dialog/>",
  ])("hides the text after %s up to its end tag, as a browser does", (open) => {
    const name = open.slice(1, -2);
    const text = emailToContentForAI({
      textHtml: `<p>Hello</p>${open}SECRETWORDS</${name}><p>After</p>`,
      textPlain: "",
      snippet: "",
    });
    expect(text).toContain("Hello");
    expect(text).toContain("After");
    expect(text).not.toContain("SECRETWORDS");
  });

  it("keeps a slash that counts inside a picture and keeps an open dialog readable", () => {
    const text = emailToContentForAI({
      textHtml:
        "<svg><title/><desc/></svg><p>Shown</p><dialog open/>Dialog text",
      textPlain: "",
      snippet: "",
    });
    expect(text).toContain("Shown");
    expect(text).toContain("Dialog text");
  });

  it("reads 200 KB of style openers without an end in well under a second", () => {
    const started = performance.now();
    const text = emailToContentForAI({
      textHtml: `<p>Hello</p>${"<style".repeat(33_500)}`,
      textPlain: "",
      snippet: "",
    });
    expect(text).toContain("Hello");
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it("takes out a tag with a very long attribute and keeps the text around it", () => {
    const text = emailToContentForAI({
      textHtml: `<p>Hi</p><img src="data:image/png;base64,${"A".repeat(8000)}">bye`,
      textPlain: "",
      snippet: "",
    });
    expect(text).toContain("Hi");
    expect(text).toContain("bye");
    expect(text).not.toContain("AAAA");
  });
});
