import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import { cssLoadsByItself } from "@/utils/email/loading-css";
import { removeLoadingHtml } from "./remove-loading-html";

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

describe("removeLoadingHtml compared with a parser that follows the standard", () => {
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
      const once = removeLoadingHtml(html);
      const problem = findLoading(once);
      if (problem) failures.push(`${problem}\n  in:  ${html}\n  out: ${once}`);
      else if (removeLoadingHtml(once) !== once) {
        failures.push(`second run changes\n  in:  ${html}\n  out: ${once}`);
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
    const output = removeLoadingHtml(html);

    expect(findLoading(output)).toBeNull();
    expect(removeLoadingHtml(output)).toBe(output);
  });

  it("returns 1,000 bodies with nothing that loads as the same string", () => {
    for (const html of generate(QUIET_PIECES, 1000, 7_654_321, 12)) {
      expect(findLoading(html), html).toBeNull();
      expect(removeLoadingHtml(html)).toBe(html);
    }
  });

  it("keeps a comment letter for letter and takes out the others as a whole", () => {
    expect(removeLoadingHtml("a<!-- x <b>y</b> -->b")).toBe(
      "a<!-- x <b>y</b> -->b",
    );
    expect(removeLoadingHtml("a<!-- x --!>b -->c")).toBe("ac");
    expect(removeLoadingHtml("a<!--> b -->c")).toBe("a<!--> b -->c");
    expect(removeLoadingHtml("a<!-- never")).toBe("a");
    expect(removeLoadingHtml("a<!--[if mso]><b>x</b><![endif]-->b")).toBe(
      "a<!--[if mso]><b>x</b><![endif]-->b",
    );
    expect(removeLoadingHtml('a<!--[if mso]><img src="u"><![endif]-->b')).toBe(
      "ab",
    );
    expect(removeLoadingHtml('<p title="<!-- x">a</p>')).toBe(
      '<p title="<!-- x">a</p>',
    );
    expect(removeLoadingHtml("<style>a{}/* <!-- */</style>b")).toBe(
      "<style>a{}/* <!-- */</style>b",
    );
    expect(
      removeLoadingHtml('<math><mi>x</mi><img src="u" alt="m"></math>y'),
    ).toBe("y");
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

        expect(ratio).toBeLessThan(20);
      },
      60_000,
    );

    it("reads tags that glue together in one pass", () => {
      for (const tail of ["img>", "svg/>", "/a b='>'>"]) {
        const html = `${"<".repeat(5000)}${tail.repeat(5000)}`;
        const start = performance.now();
        const output = removeLoadingHtml(html);
        expect(performance.now() - start).toBeLessThan(2000);
        expect(findLoading(output)).toBeNull();
      }
    });

    it("reads unclosed elements before long text and many attributes", () => {
      const start = performance.now();
      removeLoadingHtml(`${"<div>".repeat(20_000)}${"x".repeat(100_000)}`);
      expect(removeLoadingHtml(`<p${" src".repeat(150_000)}>`)).toBe("<p>");
      expect(performance.now() - start).toBeLessThan(3000);
    });

    it("reads nested conditional comments quickly", () => {
      const start = performance.now();
      removeLoadingHtml(`${"<![if ".repeat(40)}>`);
      removeLoadingHtml(`${"<!--[if a]>".repeat(40)}-->`);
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
        removeLoadingHtml(html);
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
  removeLoadingHtml(html.slice(0, 2000));
  let best = Number.POSITIVE_INFINITY;
  for (let run = 0; run < 3; run++) {
    const start = performance.now();
    removeLoadingHtml(html);
    best = Math.min(best, performance.now() - start);
  }
  return best;
}
