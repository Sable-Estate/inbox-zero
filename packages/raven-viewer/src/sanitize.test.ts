import { describe, expect, it } from "vitest";
import { cleanMailHtml } from "./sanitize";

describe("cleanMailHtml", () => {
  it("removes scripts, frames, forms and handlers", () => {
    const { html } = cleanMailHtml(
      '<p onclick="x()">Hi</p><script>alert(1)</script><iframe src="https://a.test"></iframe><form><input></form><svg onload="x()"></svg>',
    );
    expect(html).toBe("<p>Hi</p>");
  });

  it("leaves out pictures that load from outside and counts them", () => {
    const result = cleanMailHtml(
      '<img src="https://track.test/p.gif"><img src="cid:logo"><img src="data:image/png;base64,AAAA" alt="ok"><table background="https://x.test/b.png"><tr><td>a</td></tr></table>',
    );
    expect(result.picturesLeftOut).toBe(3);
    expect(result.html).toContain('src="data:image/png;base64,AAAA"');
    expect(result.html).not.toContain("track.test");
    expect(result.html).not.toContain("background=");
  });

  it("keeps only safe links", () => {
    const { html } = cleanMailHtml(
      '<a href="javascript:alert(1)">a</a><a href="https://ok.test/x">b</a><a href="mailto:a@b.test">c</a>',
    );
    expect(html).not.toContain("javascript:");
    expect(html).toContain('href="https://ok.test/x"');
    expect(html).toContain('href="mailto:a@b.test"');
  });

  it("drops style rules that could load or position things", () => {
    const { html } = cleanMailHtml(
      '<p style="color: red; background-image: url(https://t.test/x.png); position: fixed; width: 9000px">x</p><style>p{background:url(https://t.test)}</style>',
    );
    expect(html).toContain('style="color: red"');
    expect(html).not.toContain("t.test");
    expect(html).not.toContain("fixed");
  });

  it("unwraps unknown tags and keeps their text", () => {
    expect(
      cleanMailHtml("<custom-tag><b>bold</b> text</custom-tag>").html,
    ).toBe("<b>bold</b> text");
  });
});
