import { describe, expect, it } from "vitest";
import { removeLoadingHtml } from "./remove-loading-html";
import { UNCHANGED_BODIES } from "@/__tests__/unchanged-bodies";

const ADDRESS = "https://pictures.example/a.png";

describe("removeLoadingHtml", () => {
  it.each(
    UNCHANGED_BODIES.map((body) => [body.name, body.html]),
  )("returns the same string for %s", (_name, html) => {
    expect(removeLoadingHtml(html)).toBe(html);
  });

  it.each([
    ["an image", `<p>a<img src="${ADDRESS}" alt="cat">b</p>`, "<p>acatb</p>"],
    [
      "an image without alt text",
      `<p>a<img src="${ADDRESS}">b</p>`,
      "<p>ab</p>",
    ],
    [
      "an image with blank alt text",
      `<p>a<img src="${ADDRESS}" alt="  ">b</p>`,
      "<p>ab</p>",
    ],
    [
      "alt text with markup characters",
      `<img src="${ADDRESS}" alt="a &lt;b&gt; &amp; c">`,
      "a &lt;b&gt; &amp; c",
    ],
    ["an image element", `<image src="${ADDRESS}" alt="dog">x`, "dogx"],
    [
      "an image input",
      `<input type="IMAGE" src="${ADDRESS}" alt="go"><input type="text" src="${ADDRESS}">`,
      'go<input type="text">',
    ],
    [
      "a picture",
      `<picture><source srcset="${ADDRESS} 2x"><img src="${ADDRESS}" alt="pic"></picture>!`,
      "pic!",
    ],
    [
      "a picture without alt text",
      `<picture><img src="${ADDRESS}"></picture>!`,
      "!",
    ],
    [
      "elements that load",
      `<video src="${ADDRESS}" poster="${ADDRESS}"><track src="${ADDRESS}"></video><audio src="${ADDRESS}"></audio><svg><image href="${ADDRESS}"/></svg><object data="${ADDRESS}"></object><embed src="${ADDRESS}"><iframe src="${ADDRESS}"></iframe><link rel="stylesheet" href="${ADDRESS}">ok`,
      "ok",
    ],
    [
      "an unclosed video",
      `<div><video src="${ADDRESS}"><b>x</div>after`,
      "<div></div>after",
    ],
    [
      "a style element with an address",
      `<style>p{background:URL(${ADDRESS})}</style><style>@import "x.css";</style><style>p{color:red}</style>`,
      "<style>p{color:red}</style>",
    ],
    [
      "a refresh",
      `<meta http-equiv="Refresh" content="0;url=${ADDRESS}"><meta charset="utf-8">`,
      '<meta charset="utf-8">',
    ],
    [
      "attributes that load",
      `<table background="${ADDRESS}"><tr><td ping="${ADDRESS}" width="5">x</td></tr></table>`,
      '<table><tr><td width="5">x</td></tr></table>',
    ],
    [
      "style declarations with an address",
      `<div style="color:red; background : url(${ADDRESS}) ;width:1px;border-image:image-set('${ADDRESS}' 1x)">x</div>`,
      '<div style="color:red;width:1px">x</div>',
    ],
    [
      "an address written with escapes or comments",
      `<div style="color:red;background:\\75 rl(${ADDRESS});width:1px;/*c*/background-image:ur\\6c (1);list-style:\\000075rl('${ADDRESS}')">x</div>`,
      '<div style="color:red;width:1px">x</div>',
    ],
    [
      "a style attribute that holds only addresses",
      `<div style="background:url(${ADDRESS})" class="k">x</div>`,
      '<div class="k">x</div>',
    ],
    [
      "an address with a semicolon in it",
      `<div style="background:url(data:image/png;base64,AAAA);color:red">x</div>`,
      '<div style="color:red">x</div>',
    ],
  ])("takes out %s", (_name, html, expected) => {
    expect(removeLoadingHtml(html)).toBe(expected);
  });

  it.each([
    [
      "a closing tag with a space",
      '<p>Hi</p ><img src="u" alt="cat"> Hello <b>you</b>',
      "<p>Hi</p >cat Hello <b>you</b>",
    ],
    [
      "a removed element closed with a space",
      '<video src="u"></video >after',
      "after",
    ],
    [
      "a picture closed with a space",
      '<picture ><img src="u" alt="k"></picture >x',
      "kx",
    ],
    [
      "attributes with no space between",
      '<td background="u"id="a">x</td>',
      '<td id="a">x</td>',
    ],
    [
      "a style with no space after it",
      '<div background="u"style="color:red">x</div>',
      '<div style="color:red">x</div>',
    ],
    ["a slash after an attribute", '<img src="u"/>x', "x"],
    [
      "an address after a slash in a string",
      '<style>a::after{content:"/*"} b{background:url(u)}</style>',
      "",
    ],
    [
      "an address after a slash in a style attribute",
      `<div style='content:"/*" url(u)'>x</div>`,
      "<div>x</div>",
    ],
  ])("keeps the markup around %s", (_name, html, expected) => {
    expect(removeLoadingHtml(html)).toBe(expected);
  });

  it("keeps a script and a link as written and takes out a conditional comment with a picture", () => {
    const html = `<script>go()</script><a href="${ADDRESS}">x</a>`;

    expect(
      removeLoadingHtml(
        `<!--[if mso]><img src="${ADDRESS}"><![endif]-->${html}`,
      ),
    ).toBe(html);
  });

  it("shows pictures nested in other elements as their text", () => {
    expect(
      removeLoadingHtml(
        `<table><tr><td><a href="https://x.example"><img src="${ADDRESS}" alt="Logo"></a></td></tr></table>`,
      ),
    ).toBe(
      '<table><tr><td><a href="https://x.example">Logo</a></td></tr></table>',
    );
  });

  it("leaves no address in 200 mixed bodies", () => {
    const parts = [
      `<img src="${ADDRESS}" alt="x">`,
      `<div style="background:url(${ADDRESS})">`,
      `<video src="${ADDRESS}">`,
      "</div>",
      "<p>",
      "<picture>",
      `<source srcset="${ADDRESS}">`,
      `<td background="${ADDRESS}">`,
      "text",
    ];
    for (let seed = 1; seed <= 200; seed++) {
      let state = seed;
      let body = "";
      for (let index = 0; index < 20; index++) {
        state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
        body += parts[state % parts.length];
      }
      expect(removeLoadingHtml(body)).not.toContain(ADDRESS);
    }
  });

  describe("time", () => {
    it("grows with the length", () => {
      const small = "<p>Some words <b>here</b> <img src=u alt=x></p>".repeat(
        2000,
      );
      const large = small.repeat(10);

      const ratio = measure(large) / Math.max(measure(small), 0.5);

      expect(ratio).toBeLessThan(10 * 6);
    });

    it("grows with the nesting", () => {
      const small = nested(2000);
      const large = nested(20_000);

      const ratio = measure(large) / Math.max(measure(small), 0.5);

      expect(ratio).toBeLessThan(10 * 10);
    });

    it("reads html nested 20,000 deep", () => {
      const output = removeLoadingHtml(
        `${"<div>".repeat(20_000)}<img src="u" alt="deep">`,
      );

      expect(output.endsWith("deep")).toBe(true);
      expect(output).not.toContain("<img");
    });
  });
});

function nested(depth: number) {
  return `${"<div>".repeat(depth)}<img src="u" alt="deep">`;
}

function measure(html: string) {
  removeLoadingHtml(html.slice(0, 2000));
  const start = performance.now();
  removeLoadingHtml(html);
  return performance.now() - start;
}
