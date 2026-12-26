// Bodies with nothing a browser loads by itself, as HTML and as the Markdown
// answer that says the same. Made-up text only.
export const UNCHANGED_BODIES: {
  name: string;
  html: string;
  markdown: string;
}[] = [
  {
    name: "newsletter table with colours",
    html: '<table width="600" bgcolor="#f4f4f4" cellpadding="0" cellspacing="0" style="border:1px solid #ccc;color:#333"><tr><td align="center" style="padding:10px;background-color:#ffffff"><font color="#cc0000" face="Arial">Weekly news</font></td></tr><tr><td>Read more</td></tr></table>',
    markdown: "| Weekly | News |\n| --- | --- |\n| **Read** | more |",
  },
  {
    name: "nested div",
    html: '<div class="outer"><div class="inner"><div>deep text</div></div></div>',
    markdown: "> outer\n>\n> > inner\n> >\n> > > deep text",
  },
  {
    name: "span with style",
    html: '<p>Total: <span style="color:#008000;font-weight:bold">42</span> items</p>',
    markdown: "Total: **42** items",
  },
  {
    name: "font tag",
    html: '<font size="3" color="blue">Blue words</font>',
    markdown: "Blue words",
  },
  {
    name: "tel link",
    html: '<p>Call <a href="tel:+15550100">555 0100</a></p>',
    markdown: "Call [555 0100](tel:+15550100)",
  },
  {
    name: "mailto link",
    html: '<p>Write to <a href="mailto:team@example.com?subject=Hi">the team</a></p>',
    markdown: "Write to [the team](mailto:team@example.com?subject=Hi)",
  },
  {
    name: "link with target",
    html: '<a href="https://example.com/page" target="_blank" rel="noopener">Open</a>',
    markdown: "[Open](https://example.com/page)",
  },
  {
    name: "horizontal rule",
    html: "<p>Above</p><hr><p>Below</p>",
    markdown: "Above\n\n---\n\nBelow",
  },
  {
    name: "unordered list",
    html: "<ul><li>one</li><li>two</li><li>three</li></ul>",
    markdown: "- one\n- two\n- three",
  },
  {
    name: "ordered list",
    html: '<ol start="3"><li>three</li><li>four</li></ol>',
    markdown: "3. three\n4. four",
  },
  {
    name: "right to left",
    html: '<p dir="rtl">مرحبا بالعالم</p>',
    markdown: "مرحبا بالعالم",
  },
  {
    name: "entities",
    html: "<p>Fish &amp; chips &lt;3 &copy; 2026 &nbsp;&euro;5</p>",
    markdown: "Fish &amp; chips &lt;3 &copy; 2026 &euro;5",
  },
  {
    name: "doctype and document",
    html: '<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Transitional//EN" "http://www.w3.org/TR/xhtml1/DTD/xhtml1-transitional.dtd"><html><head><title>Hi</title></head><body bgcolor="#ffffff"><p>Hello</p></body></html>',
    markdown: "# Hi\n\nHello",
  },
  {
    name: "outlook comment",
    html: "<!--[if mso]><table><tr><td><![endif]--><div>Outlook text</div><!--[if mso]></td></tr></table><![endif]-->",
    markdown: "Outlook text\n\n<!-- a comment -->",
  },
  {
    name: "unclosed tags",
    html: "<p>one<p>two<b>bold<i>both",
    markdown: "one\n\ntwo **bold *both",
  },
  {
    name: "emoji",
    html: "<p>Thanks 🎉👍 see you 😀</p>",
    markdown: "Thanks 🎉👍 see you 😀",
  },
  {
    name: "headings",
    html: "<h1>Title</h1><h2>Sub</h2><h3>Small</h3>",
    markdown: "# Title\n\n## Sub\n\n### Small",
  },
  {
    name: "blockquote",
    html: "<blockquote>Quoted <b>text</b></blockquote><p>Reply</p>",
    markdown: "> Quoted **text**\n\nReply",
  },
  {
    name: "code block",
    html: "<pre><code>const a = 1;\nconst b = 2;</code></pre>",
    markdown: "```js\nconst a = 1;\nconst b = 2;\n```",
  },
  {
    name: "table with header and footer",
    html: "<table><thead><tr><th>Item</th><th>Cost</th></tr></thead><tbody><tr><td>Pen</td><td>1</td></tr></tbody><tfoot><tr><td>Sum</td><td>1</td></tr></tfoot></table>",
    markdown: "| Item | Cost |\n| ---- | ---- |\n| Pen | 1 |\n| Sum | 1 |",
  },
  {
    name: "class and id attributes",
    html: '<div id="top" class="a b c" data-x="1" title="Tip" lang="de">Hallo</div>',
    markdown: "[Top](#top)\n\nHallo",
  },
  {
    name: "inline formatting",
    html: "<p><strong>s</strong> <em>e</em> <u>u</u> <s>x</s> <sup>2</sup> <sub>3</sub> <code>c</code></p>",
    markdown: "**s** *e* ~~x~~ `c`",
  },
  {
    name: "line breaks",
    html: "<p>Line one<br>Line two<br/>Line three</p>",
    markdown: "Line one  \nLine two\n\nLine three",
  },
  {
    name: "plain text",
    html: "Just some plain words, nothing else.",
    markdown: "Just some plain words, nothing else.",
  },
  {
    name: "link with a long address",
    html: '<a href="https://example.com/a/b/c?x=1&amp;y=2#frag">Long</a>',
    markdown: "[Long](https://example.com/a/b/c?x=1&y=2#frag)",
  },
  {
    name: "button-like link",
    html: '<table role="presentation"><tr><td style="background:#0055ff;border-radius:4px"><a href="https://example.com/go" style="color:#ffffff;text-decoration:none;padding:8px 16px;display:inline-block">Go</a></td></tr></table>',
    markdown: "[**Go**](https://example.com/go)",
  },
  {
    name: "details and summary",
    html: "<details><summary>More</summary><p>Hidden text</p></details>",
    markdown: "<details><summary>More</summary>\n\nHidden text\n\n</details>",
  },
  {
    name: "style with no address",
    html: "<style>p{color:red}</style><p>Red</p>",
    markdown: "Red",
  },
  {
    name: "form control",
    html: '<form action="https://example.com/post"><input type="text" name="q" value="x"><button type="submit">Send</button></form>',
    markdown: "Send",
  },
  {
    name: "footnote",
    html: "<p>Claim<sup>1</sup></p><p>1. The note</p>",
    markdown: "Claim[^1]\n\n[^1]: The note.",
  },
];
