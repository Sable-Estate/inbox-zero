import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import { sanitizeAiHtml } from "./sanitize-ai-html";

// parse5 comes with cheerio; it reads html the way the standard says.
type Parse5 = {
  parse: (html: string, options: { scriptingEnabled: boolean }) => object;
  parseFragment: (
    context: object,
    html: string,
    options: { scriptingEnabled: boolean },
  ) => object;
  defaultTreeAdapter: {
    createElement: (name: string, namespace: string, attrs: []) => object;
  };
  html: { NS: { HTML: string } };
};
const parse5 = createRequire(require.resolve("cheerio"))("parse5") as Parse5;

type Node = {
  nodeName: string;
  tagName?: string;
  attrs?: { name: string; value: string }[];
  childNodes?: Node[];
  content?: Node;
};

const ADDRESS = "https://pictures.example/a.png";

// The inputs of the cleaner this one replaces: [name, html, what that one gave].
// Only the first two are used; the cleaner here may write other text.
const LIVE_CASES: [string, string, string][] = [
  ["an image", `<p>a<img src="${ADDRESS}" alt="cat">b</p>`, "<p>acatb</p>"],
  ["an image without alt text", `<p>a<img src="${ADDRESS}">b</p>`, "<p>ab</p>"],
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
];

const LOADING_CSS = /url\s*\(|image-set\s*\(|@import/i;

function cssLoadsByItself(css: string) {
  return LOADING_CSS.test(css);
}

const LOADING_ELEMENTS = new Set([
  "img",
  "image",
  "source",
  "track",
  "video",
  "audio",
  "svg",
  "math",
  "object",
  "embed",
  "iframe",
  "link",
]);
const LOADING_ATTRIBUTES = new Set([
  "src",
  "srcset",
  "poster",
  "background",
  "ping",
]);

const LOADING_PIECES = [
  '<img src="https://p.example/a.png" alt="cat">',
  "<IMG SRC=https://p.example/b.png>",
  "<img/src=x alt=y>",
  '<image src="x" alt="z">',
  '<input type="image" src="x" alt="go">',
  '<video src="x" poster="y"><source src="z"></video>',
  '<picture><source srcset="x 2x"><img src="y" alt="p"></picture>',
  '<svg><image href="x"/></svg>',
  '<svg><title><img src="x"></title></svg>',
  "<math><mi>x</mi><textarea><img src=x></textarea></math>",
  "<math><title><img src=x></title>",
  '<object data="x"></object>',
  '<embed src="x">',
  '<iframe src="x"></iframe>',
  '<link rel="stylesheet" href="x">',
  '<meta http-equiv="refresh" content="0;url=x">',
  '<div style="background:url(x)">',
  "<style>p{background:url(x)}</style>",
  '<td background="x">',
  '<a ping="x" href="y">',
  "<audio src=x></audio>",
];
const COMMENT_PIECES = [
  "<!-- note -->",
  "<!---->",
  "<!-->",
  "<!--->",
  "<!--",
  "-->",
  "--!>",
  "<!-- x --!>",
  "<!--a--!-->",
  "<!--[if mso]>",
  "<![endif]-->",
  '<!--[if mso]><img src="x"><![endif]-->',
  "<!--[if mso]><table><tr><td>t</td></tr></table><![endif]-->",
  "<![if !mso]>",
  '<![if !mso]><img src="x">',
  "<![endif]>",
  "<!--[if !mso]><!-->",
  "<!--<![endif]-->",
  "<![CDATA[ a > b ]]>",
  "<![CDATA[ </math> ]]>",
  "<!x>",
  "<?php x ?>",
  "<? y >",
  "</ x>",
  "</>",
  "</3>",
  "<!DOCTYPE html>",
  "<!-- <script> -->",
  "<!-- </style> -->",
];
const STRUCTURE_PIECES = [
  "</style/>",
  "<style/>",
  "</script/>",
  "<script><!--<script>",
  "<frameset>",
  "</a b='>'>",
  "<p>",
  "</p>",
  "<div>",
  "</div>",
  "<b>",
  "</b>",
  "text ",
  "&lt;img src=x&gt; ",
  "&amp;",
  "<table>",
  "<tr><td>",
  "</td></tr>",
  "</table>",
  "<select>",
  "<option>",
  "</select>",
  "<template>",
  "</template>",
  "<noscript>",
  "</noscript>",
  "<noembed>",
  "</noembed>",
  "<noframes>",
  "</noframes>",
  "<xmp>",
  "</xmp>",
  "<plaintext>",
  "<script>",
  "</script>",
  "<style>",
  "</style>",
  "<title>",
  "</title>",
  "<textarea>",
  "</textarea>",
  "<svg>",
  "</svg>",
  "<math>",
  "</math>",
  "<annotation-xml encoding=text/html>",
  "<foreignObject>",
  "<desc>",
  "<mi>",
  "<STYLE>",
  "</SCRIPT >",
  '<a href="',
  '<a title="<!--" href="x">',
  "<a title='-->' ",
  '<div class="',
  "'",
  '"',
  ">",
  "<",
  "<<",
  "<!",
  "<!-",
  "<!--[if",
  "-- ",
];

const QUIET_PIECES = [
  "<p>",
  "</p>",
  "<div>",
  "</div>",
  "<b>text</b>",
  "Plain words. ",
  "&amp; &lt;b&gt; &copy; ",
  '<a href="https://x.example/p?q=1">link</a>',
  "<table><tr><td>cell</td></tr></table>",
  "<br/>",
  "<style>p{color:red}</style>",
  "<script>go()</script>",
  "<!-- note -->",
  "<!-- a <b>tag</b> in a note -->",
  "<!---->",
  "<!-- a - b -- c -->",
  "<!--[if mso]><table><tr><td>t</td></tr></table><![endif]-->",
  "<!--[if gte mso 9]><xml><o:OfficeDocumentSettings><o:AllowPNG/></o:OfficeDocumentSettings></xml><![endif]-->",
  "<!--[if !mso]><!--><p>x</p><!--<![endif]-->",
  "<!--[if mso]><p>a<!-- b --><![endif]-->",
  "<![if !mso]>",
  "<![endif]>",
  '<div style="color:red;width:1px">x</div>',
  "<blockquote>quoted</blockquote>",
  "<!DOCTYPE html>",
  "<?xml version='1.0'?>",
  "\n",
];

describe("sanitizeAiHtml compared with a parser that follows the standard", () => {
  it("leaves nothing that loads by itself in 3,000 generated bodies", () => {
    const failures: string[] = [];
    const pieces = [
      ...LOADING_PIECES,
      ...COMMENT_PIECES,
      ...COMMENT_PIECES,
      ...STRUCTURE_PIECES,
      ...STRUCTURE_PIECES,
    ];
    for (const html of generate(pieces, 3000, 20_261_226, 14)) {
      const once = sanitizeAiHtml(html);
      const problem = findLoading(once);
      if (problem) failures.push(`${problem}\n  in:  ${html}\n  out: ${once}`);
      else {
        const again = findLoading(sanitizeAiHtml(once));
        if (again) failures.push(`second run: ${again}\n  in:  ${html}`);
      }
    }
    expect(failures.slice(0, 10).join("\n")).toBe("");
    expect(failures.length).toBe(0);
  });

  it.each([
    ["a comment ended by --!>", "<!-- x --!><img src=u alt=a> -->"],
    ["a comment that never ends", '<!-- x <img src="u">'],
    ["a comment ended by <!-->", "<!--><img src=u alt=a> -->"],
    ["a comment ended by <!--->", "<!---><img src=u alt=a> -->"],
    [
      "an Outlook comment with a picture",
      '<!--[if mso]><img src="u"><![endif]-->',
    ],
    ["a conditional bogus comment", "<![if <img src=u>]>"],
    ["a comment in xmp", "<xmp><!--</xmp><img src=u alt=a>-->"],
    ["a comment in noscript", "<noscript><!--</noscript><img src=u>-->"],
    ["a title in math", "<math><title><img src=u></title></math>x"],
    ["a textarea in math", "<math><textarea><img src=u></textarea></math>x"],
    ["a textarea in an unclosed math", "<math><textarea><img src=u></math>"],
    [
      "a CDATA section in math",
      "<math><![CDATA[ > </math> ]]><textarea><img src=u></textarea>",
    ],
    ["a style after a select", "<select><xmp><style><input type=image src=u>"],
    ["a closing tag with a quoted >", '</a b=">"><image href=u>">'],
    ["a style closed with a slash", "<style></style/><img src=u alt=a>"],
    ["a self-closing style", "<style/><textarea></style><p background=u>"],
    [
      "a script that opens a script in a comment",
      "<script><!--<script></script><style></script><img src=u></style>",
    ],
    ["a title in a frameset", "<frameset><title><frame src=u>"],
    ["a tag glued from text", "<<img src=u>img src=u>"],
    ["a comment in xmp", "<xmp><!--</xmp><img src=u alt=a>-->"],
    ["a comment in a raw text bogus tag", "</ x><!-- </x> --><img src=u>"],
  ])("leaves nothing that loads for %s", (_name, html) => {
    const output = sanitizeAiHtml(html);

    expect(findLoading(output)).toBeNull();
    expect(findLoading(sanitizeAiHtml(output))).toBeNull();
  });

  it.each(
    LIVE_CASES,
  )("leaves nothing that loads for the input %s", (_name, html) => {
    const output = sanitizeAiHtml(html);

    expect(findLoading(output)).toBeNull();
    expect(output).not.toContain(ADDRESS);
    expect(findLoading(sanitizeAiHtml(output))).toBeNull();
  });

  it("shows the alt text of a picture and no address", () => {
    expect(sanitizeAiHtml(`<p>a<img src="${ADDRESS}" alt="cat">b</p>`)).toBe(
      "<p>acatb</p>",
    );
    expect(sanitizeAiHtml(`<picture><img src="${ADDRESS}"></picture>!`)).toBe(
      "!",
    );
  });

  it("counts plain text after too many tags as removed, never as loading", () => {
    const html = `${"<b>".repeat(20_001)}<img src="${ADDRESS}" alt="x">text`;
    const output = sanitizeAiHtml(html);

    expect(output).not.toContain("<img");
    expect(findLoading(output)).toBeNull();
  });

  it("leaves nothing that loads, and no comment, in 1,000 quiet bodies", () => {
    for (const html of generate(QUIET_PIECES, 1000, 7_654_321, 12)) {
      const output = sanitizeAiHtml(html);
      expect(findLoading(output), html).toBeNull();
      expect(output, html).not.toContain("<!--");
      expect(findLoading(sanitizeAiHtml(output)), html).toBeNull();
    }
  });

  it("takes out comments, also those of a mail client, with what they hold", () => {
    expect(sanitizeAiHtml("a<!-- x <b>y</b> -->b")).toBe("ab");
    expect(sanitizeAiHtml("a<!-- x --!>b -->c")).toBe("ac");
    expect(sanitizeAiHtml("a<!-- never")).toBe("a");
    expect(sanitizeAiHtml('a<!--[if mso]><img src="u"><![endif]-->b')).toBe(
      "ab",
    );
    expect(
      sanitizeAiHtml('<math><mi>x</mi><img src="u" alt="m"></math>y'),
    ).not.toContain("<img");
  });

  describe("time", () => {
    const cases: [string, string][] = [
      ["<!--", "<!--"],
      ["<!-->", "<!-->"],
      ["<!--->", "<!--->"],
      ["<!-- a --!>", "<!-- a --!>"],
      ["<div>", "<div>"],
      ["<p><b><i>", "<p><b><i>"],
      ["<math>", "<math>"],
      ["<a title='", "<a title='"],
      ["<![CDATA[", "<![CDATA["],
      ["<!--[if mso]>", "<!--[if mso]>x<![endif]-->"],
      ["<![if x]>", "<![if x]>"],
      ["<noscript>", "<noscript>"],
      ["<xmp>", "<xmp>"],
      ["<plaintext>", "<plaintext>"],
      ["<select><style>", "<select><style>"],
      ["</a b='", "</a b='"],
    ];
    it.each(cases)(
      "grows with the length of %s",
      (_name, unit) => {
        const small = unit.repeat(10_000);
        const large = unit.repeat(100_000);

        // A busy machine can slow one run down; the best of three is the cost.
        const ratio = Math.min(
          ...[1, 2, 3].map(
            () => measure(large) / Math.max(measure(small), 0.5),
          ),
        );

        // Ten times the text may take up to fifty times as long on a busy machine;
        // quadratic reading would take a hundred times.
        expect(ratio).toBeLessThan(50);
      },
      60_000,
    );

    it("reads tags that glue together in one pass", () => {
      for (const tail of ["img>", "svg/>", "/a b='>'>"]) {
        const html = `${"<".repeat(5000)}${tail.repeat(5000)}`;
        const start = performance.now();
        const output = sanitizeAiHtml(html);
        expect(performance.now() - start).toBeLessThan(2000);
        expect(findLoading(output)).toBeNull();
      }
    });

    it("reads unclosed elements before long text and many attributes", () => {
      const start = performance.now();
      sanitizeAiHtml(`${"<div>".repeat(20_000)}${"x".repeat(100_000)}`);
      expect(sanitizeAiHtml(`<p${" src".repeat(150_000)}>`)).toBe("<p></p>");
      expect(performance.now() - start).toBeLessThan(3000);
    });

    it("reads nested conditional comments quickly", () => {
      const start = performance.now();
      sanitizeAiHtml(`${"<![if ".repeat(40)}>`);
      sanitizeAiHtml(`${"<!--[if a]>".repeat(40)}-->`);
      expect(performance.now() - start).toBeLessThan(1000);
    });

    it("reads 100 KB of comment starts quickly", () => {
      for (const unit of [
        "<!--",
        "<!-->",
        "<div>",
        "<!--[if x]>",
        "<noscript>",
      ]) {
        const html = unit.repeat(Math.ceil(100_000 / unit.length));
        const start = performance.now();
        sanitizeAiHtml(html);
        expect(performance.now() - start).toBeLessThan(5000);
      }
    });
  });
});

function findLoading(html: string) {
  for (const scriptingEnabled of [true, false]) {
    const page = parse5.parse(html, { scriptingEnabled }) as unknown as Node;
    const context = parse5.defaultTreeAdapter.createElement(
      "div",
      parse5.html.NS.HTML,
      [],
    );
    const fragment = parse5.parseFragment(context, html, {
      scriptingEnabled,
    }) as unknown as Node;
    for (const [label, root] of [
      ["page", page],
      ["div", fragment],
    ] as const) {
      const found = loadingIn(root);
      if (found) return `${found} (${label}, scripting ${scriptingEnabled})`;
    }
  }
  return null;
}

function loadingIn(node: Node): string | null {
  const name = node.tagName;
  if (name) {
    if (LOADING_ELEMENTS.has(name)) return `<${name}>`;
    const attributes = node.attrs ?? [];
    for (const { name: attribute, value } of attributes) {
      if (LOADING_ATTRIBUTES.has(attribute)) return `${name} ${attribute}`;
      if (attribute === "style" && cssLoadsByItself(value)) {
        return `${name} style`;
      }
      if (
        name === "input" &&
        attribute === "type" &&
        value.trim().toLowerCase() === "image"
      ) {
        return "input type=image";
      }
      if (
        name === "meta" &&
        attribute === "http-equiv" &&
        value.trim().toLowerCase() === "refresh"
      ) {
        return "meta refresh";
      }
    }
    if (name === "style") {
      const text = (node.childNodes ?? [])
        .map((child) => (child as unknown as { value?: string }).value ?? "")
        .join("");
      if (cssLoadsByItself(text)) return "style element";
    }
  }
  for (const child of node.childNodes ?? []) {
    const found = loadingIn(child);
    if (found) return found;
  }
  return node.content ? loadingIn(node.content) : null;
}

function* generate(
  pieces: string[],
  count: number,
  seed: number,
  maxPieces: number,
) {
  let state = seed;
  // mulberry32: a small seeded generator.
  const next = (limit: number) => {
    state = (state + 0x6d_2b_79_f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed);
    return Math.floor(
      (((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296) * limit,
    );
  };
  for (let index = 0; index < count; index++) {
    let body = "";
    const length = 2 + next(maxPieces);
    for (let part = 0; part < length; part++) {
      body += pieces[next(pieces.length)];
    }
    yield body;
  }
}

function measure(html: string) {
  sanitizeAiHtml(html.slice(0, 2000));
  let best = Number.POSITIVE_INFINITY;
  for (let run = 0; run < 3; run++) {
    const start = performance.now();
    sanitizeAiHtml(html);
    best = Math.min(best, performance.now() - start);
  }
  return best;
}
