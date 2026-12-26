import { describe, expect, it } from "vitest";
import { picturesAsAltText } from "./pictures-as-alt-text";

const PIC = "https://pictures.example/a.png";

describe("picturesAsAltText in text", () => {
  it.each([
    ["markdown", `Hi ![a cat](${PIC}) bye`, "Hi a cat bye"],
    [
      "markdown with a title",
      `Hi ![a cat](${PIC} "Title") bye`,
      "Hi a cat bye",
    ],
    ["markdown in angle brackets", `Hi ![a cat](<${PIC}>) bye`, "Hi a cat bye"],
    [
      "markdown with parentheses in the address",
      "Hi ![a cat](https://pictures.example/a_(1).png) bye",
      "Hi a cat bye",
    ],
    ["reference", `Hi ![a cat][p] bye\n\n[p]: ${PIC}`, "Hi a cat bye"],
    [
      "collapsed reference",
      `Hi ![a cat][] bye\n\n[a cat]: ${PIC}`,
      "Hi a cat bye",
    ],
    [
      "shortcut reference",
      `Hi ![a cat] bye\n\n[a cat]: ${PIC}`,
      "Hi a cat bye",
    ],
    ["html", `Hi <img src="${PIC}" alt="a cat"> bye`, "Hi a cat bye"],
    [
      "html with single quotes",
      `Hi <img src='${PIC}' alt='a cat'/> bye`,
      "Hi a cat bye",
    ],
    [
      "html with alt first",
      `Hi <IMG alt="a cat" src="${PIC}" /> bye`,
      "Hi a cat bye",
    ],
    [
      "html with an entity",
      `Hi <img src="${PIC}" alt="cats &amp; dogs"> bye`,
      "Hi cats & dogs bye",
    ],
    [
      "html picture",
      `Hi <picture><source srcset="${PIC}"><img src="${PIC}" alt="a cat"></picture> bye`,
      "Hi a cat bye",
    ],
    ["html without alt text", `Hi <img src="${PIC}"> bye`, "Hi  bye"],
  ])("turns a %s picture into its alt text", (_kind, input, expected) => {
    expect(picturesAsAltText(input, "text")).toBe(expected);
  });

  it("keeps links, text and a reference that a link uses", () => {
    const input = `[site][s] and ![cat][p]\n\n[s]: https://site.example\n[p]: ${PIC}`;

    expect(picturesAsAltText(input, "text")).toBe(
      "[site][s] and cat\n\n[s]: https://site.example",
    );
  });

  it("leaves a link that held a picture with the alt text as its label", () => {
    expect(
      picturesAsAltText(`[![logo](${PIC})](https://site.example)`, "text"),
    ).toBe("[logo](https://site.example)");
  });

  it("drops a link that is empty once its picture is gone", () => {
    expect(
      picturesAsAltText(`See [![](${PIC})](https://site.example) now`, "text"),
    ).toBe("See  now");
    expect(
      picturesAsAltText(
        `See <a href="https://site.example"><img src="${PIC}"></a> now`,
        "text",
      ),
    ).toBe("See  now");
  });

  it("returns text without pictures as it was", () => {
    const input = "Plain *text*, a [link](https://site.example) and a ! mark.";
    expect(picturesAsAltText(input, "text")).toBe(input);
  });
});

describe("picturesAsAltText in html", () => {
  it.each([
    [
      "an html picture",
      `<p>Hi <img src="${PIC}" alt="a cat"></p>`,
      "<p>Hi a cat</p>",
    ],
    [
      "an html picture with an entity",
      `<p><img src="${PIC}" alt="cats &amp; dogs"></p>`,
      "<p>cats &amp; dogs</p>",
    ],
    [
      "a markdown picture",
      `<p>Hi ![a <b>cat</b>](${PIC})</p>`,
      "<p>Hi a &lt;b&gt;cat&lt;/b&gt;</p>",
    ],
    [
      "a picture in a link",
      `<a href="https://site.example"><img src="${PIC}" alt="logo"></a>`,
      '<a href="https://site.example">logo</a>',
    ],
    [
      "a picture without alt text in a link",
      `x<a href="https://site.example"><img src="${PIC}"></a>y`,
      "xy",
    ],
  ])("turns %s into its alt text", (_kind, input, expected) => {
    expect(picturesAsAltText(input, "html")).toBe(expected);
  });
});

describe("picturesAsAltText edge cases", () => {
  it.each([
    ["text", "text"],
    ["html", "html"],
  ] as const)("leaves no picture when removing one joins a new one in %s", (_name, mode) => {
    const input = `<im<img src="https://pictures.example/x.png" alt="">g src=https://pictures.example/a.png alt="a cat">`;

    expect(picturesAsAltText(input, mode)).not.toMatch(
      /<img|pictures\.example/,
    );
  });

  it("removes a picture whose address has an apostrophe", () => {
    expect(
      picturesAsAltText(
        "Hi <img src=https://p.example/o'x.png alt=cat> bye",
        "html",
      ),
    ).toBe("Hi cat bye");
  });

  it("reads alt and not data-alt", () => {
    expect(
      picturesAsAltText(
        '<img data-alt="no" src="https://p.example/a.png" alt="yes">',
        "text",
      ),
    ).toBe("yes");
  });

  it("keeps an entity in markdown alt text as it is in html", () => {
    expect(picturesAsAltText(`![a &amp; b](${PIC})`, "html")).toBe("a &amp; b");
  });

  it("finds a reference definition in text with CRLF line endings", () => {
    expect(
      picturesAsAltText(`Hi ![cat][p]\r\n\r\n[p]: ${PIC}\r\n`, "text"),
    ).toBe("Hi cat");
  });

  it.each([
    ["a title in parentheses", `![cat](${PIC} (the cat))`],
    ["a title with an escaped quote", `![cat](${PIC} "the \\"cat\\"")`],
  ])("reads a picture with %s", (_name, input) => {
    expect(picturesAsAltText(input, "text")).toBe("cat");
  });

  it("drops a reference link that is empty once its picture is gone", () => {
    expect(
      picturesAsAltText(
        `See [![][p]][s] now\n\n[p]: ${PIC}\n[s]: https://site.example`,
        "text",
      ),
    ).toBe("See  now");
  });
});
