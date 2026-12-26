/** @vitest-environment jsdom */

import { describe, expect, it } from "vitest";
import { sanitizeAiHtml } from "./sanitize-ai-html";

const OUTSIDE = "https://pictures.example/a.png";
const SIGNATURE = "<p>-- Sam</p>";

describe("sanitizeAiHtml", () => {
  it("keeps the short list of tags", () => {
    const html =
      '<h2>Title</h2><p>One<br>two <b>bold</b> <strong>s</strong> <i>it</i> <em>e</em> <u>un</u></p><ul><li>a</li></ul><ol><li>b</li></ol><blockquote>q</blockquote><table><tbody><tr><th>h</th><td colspan="2">c</td></tr></tbody></table><a href="https://site.example/x?a=1&amp;b=2">link</a><a href="mailto:a@site.example">mail</a>';

    expect(sanitizeAiHtml(html)).toBe(
      '<h2>Title</h2><p>One<br>two <b>bold</b> <strong>s</strong> <i>it</i> <em>e</em> <u>un</u></p><ul><li>a</li></ul><ol><li>b</li></ol><blockquote>q</blockquote><table><tbody><tr><th>h</th><td colspan="2">c</td></tr></tbody></table><a href="https://site.example/x?a=1&amp;b=2">link</a><a href="mailto:a@site.example">mail</a>',
    );
  });

  it.each([
    ["<img>", `<p>a <img src="${OUTSIDE}" alt="cat"> b</p>`, "<p>a cat b</p>"],
    ["<image>", `<image src="${OUTSIDE}" alt="cat">`, "cat"],
    [
      "<input type=image>",
      `<input type="image" src="${OUTSIDE}" alt="cat">`,
      "cat",
    ],
    [
      "<video poster>",
      `<video poster="${OUTSIDE}" src="${OUTSIDE}">fallback</video>`,
      "fallback",
    ],
    [
      "<body background>",
      `<body background="${OUTSIDE}"><p>text</p></body>`,
      "<p>text</p>",
    ],
    [
      "<table background>",
      `<table background="${OUTSIDE}"><tr><td background="${OUTSIDE}" bgcolor="red">c</td></tr></table>`,
      "<table><tr><td>c</td></tr></table>",
    ],
    [
      "style with url(...)",
      `<p style="background:url(${OUTSIDE})" class="x" id="y">text</p><style>p{background:url(${OUTSIDE})}</style>`,
      "<p>text</p>",
    ],
    [
      "<svg><image>",
      `<svg><image href="${OUTSIDE}"></image><text>label</text></svg>`,
      "label",
    ],
    [
      "srcset",
      `<picture><source srcset="${OUTSIDE} 2x"><img srcset="${OUTSIDE} 2x" alt="cat"></picture>`,
      "cat",
    ],
    ["<img without end", `<p>a</p><img src="${OUTSIDE}" alt="cat"`, "<p>a</p>"],
    [
      "entities in the address",
      `<img src="https&#58;//pictures.example/a.png" alt="cat"><img src="&#104;ttps://pictures.example/b.png">`,
      "cat",
    ],
    ["an unfinished comment", `<p>a</p><!-- <img src="${OUTSIDE}"`, "<p>a</p>"],
    [
      "a link that is not http, https or mailto",
      '<a href="javascript:alert(1)">js</a><a href="  java&#10;script:x">js2</a><a href="data:text/html,x">d</a><a href="/path">p</a>',
      "jsjs2dp",
    ],
    [
      "background and onerror attributes",
      `<div onclick="x()"><p onmouseover="y()" background="${OUTSIDE}">t</p></div>`,
      "<p>t</p>",
    ],
  ])("takes out what loads: %s", (_kind, html, expected) => {
    const result = sanitizeAiHtml(html);

    expect(result).toBe(expected);
    expect(result).not.toContain("pictures.example");
  });

  it.each([
    ["<img without end", `<p>a</p><img src="${OUTSIDE}" alt="cat"`],
    ["an open comment", "<p>a</p><!-- note"],
    ["open tags", "<p>a <b>bold <i>both"],
    ["an open link", '<a href="https://site.example">link'],
    ["an open table", "<table><tr><td>cell"],
    ["an open attribute", `<a href="https://site.example`],
    ["an open style", "<style>p{color:red"],
  ])("keeps a signature outside after %s", (_kind, html) => {
    const sanitized = sanitizeAiHtml(html);
    const document = new DOMParser().parseFromString(
      `<blockquote id="original">${sanitized}</blockquote>${SIGNATURE}`,
      "text/html",
    );

    expect(document.body.lastElementChild?.outerHTML).toBe(SIGNATURE);
    expect(
      document.getElementById("original")?.nextElementSibling?.tagName,
    ).toBe("P");
    expect(document.querySelectorAll("blockquote")).toHaveLength(1);
  });

  it.each([
    [
      "blocks that are dropped",
      "<div>one</div><div>two</div>",
      "one<br>two<br>",
    ],
    ["a nested block", "<div><div>one</div></div>x", "one<br>x"],
    ["a rule", "one<hr>two", "one<br>two"],
    ["an open head", "<head><p>Hello", "<p>Hello</p>"],
    ["a text box", "<textarea>hey</textarea>", "hey"],
    ["noscript", "<noscript>hey</noscript>", "hey"],
    ["a table cell without a table", "<td>x</td>", "x"],
    ["a list item without a list", "<li>x</li>", "x"],
    [
      "a cell in a table",
      "<table><tr><td>x</table>",
      "<table><tr><td>x</td></tr></table>",
    ],
  ])("handles %s", (_kind, html, expected) => {
    expect(sanitizeAiHtml(html)).toBe(expected);
  });

  it("keeps code, a code block with its line breaks, strike, sup and sub", () => {
    const html =
      "<p>Use <code>a &lt; b</code> and <s>old</s> x<sup>2</sup> H<sub>2</sub>O</p><pre><code>line one\n  line two\nline three</code></pre>";

    expect(sanitizeAiHtml(html)).toBe(html);
  });

  it.each([
    ["rtl", '<p dir="rtl">שלום עולם</p>'],
    ["ltr", '<blockquote dir="ltr">hello</blockquote>'],
    ["auto", '<ul dir="auto"><li dir="auto">x</li></ul>'],
    ["on a code block", '<pre dir="ltr">a\nb\nc</pre>'],
  ])("keeps dir %s on a block", (_kind, html) => {
    expect(sanitizeAiHtml(html)).toBe(html);
  });

  it("drops a dir that is not rtl, ltr or auto, and dir on other tags", () => {
    expect(sanitizeAiHtml('<p dir="sideways">a</p><b dir="rtl">b</b>')).toBe(
      "<p>a</p><b>b</b>",
    );
  });

  it.each([
    ["no alt", `<a href="https://site.example/x"><img src="${OUTSIDE}"></a>`],
    [
      "empty alt",
      `<a href="https://site.example/x"><img src="${OUTSIDE}" alt=""></a>`,
    ],
  ])("leaves nothing of a link that held only a picture with %s", (_kind, html) => {
    expect(sanitizeAiHtml(`<p>a ${html} b</p>`)).toBe("<p>a  b</p>");
  });

  it.each([
    [
      "spaces around the picture",
      `<a href="https://x.example/">\n<img src="${OUTSIDE}">\n</a>`,
    ],
    [
      "a tag around the picture",
      `<a href="https://x.example/"><b><img src="${OUTSIDE}"></b></a>`,
    ],
  ])("leaves nothing of a link with %s", (_kind, html) => {
    expect(sanitizeAiHtml(`<p>a ${html} b</p>`)).toBe("<p>a  b</p>");
  });

  it("keeps a link whose picture has alt text", () => {
    expect(
      sanitizeAiHtml(
        `<a href="https://site.example/x"><img src="${OUTSIDE}" alt="cat"></a>`,
      ),
    ).toBe('<a href="https://site.example/x">cat</a>');
  });

  it("escapes text so it can't open a tag", () => {
    expect(sanitizeAiHtml('<img alt="&lt;b&gt;x&lt;/b&gt;">')).toBe(
      "&lt;b&gt;x&lt;/b&gt;",
    );
    expect(sanitizeAiHtml("a &lt;script&gt; b")).toBe("a &lt;script&gt; b");
  });

  it.each([
    "<a ",
    "<img ",
    "![",
    "![a](",
    "<b>",
    "<div>",
  ])("takes 1 MB of %s in under a second", (piece) => {
    const input = piece.repeat(Math.floor(1_000_000 / piece.length));

    const start = performance.now();
    sanitizeAiHtml(input);

    expect(performance.now() - start).toBeLessThan(1000);
  });

  it.each([
    ["side by side", `<a href="https://a.example">x</a>`.repeat(9500)],
    ["empty, side by side", `<a href="https://a.example"></a>`.repeat(9500)],
    [
      "inside each other, closed",
      `${'<a href="https://a.example">'.repeat(9500)}${"</a>".repeat(9500)}`,
    ],
    [
      "inside each other, not closed",
      '<a href="https://a.example">'.repeat(19_000),
    ],
  ])("reads 19,000 tags of links %s in under 1.5 seconds", (_kind, html) => {
    sanitizeAiHtml("<p>warm up</p>");
    const start = performance.now();
    sanitizeAiHtml(html);

    expect(performance.now() - start).toBeLessThan(1500);
  });
});
