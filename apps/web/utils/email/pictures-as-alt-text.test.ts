import { describe, expect, it } from "vitest";
import { picturesAsAltText } from "./pictures-as-alt-text";

const PIC = "https://pictures.example/a.png";

describe("picturesAsAltText", () => {
  it.each([
    ["inline", `Hi ![a cat](${PIC}) bye`, "Hi a cat bye"],
    ["with a title", `Hi ![a cat](${PIC} "Title") bye`, "Hi a cat bye"],
    ["in angle brackets", `Hi ![a cat](<${PIC}>) bye`, "Hi a cat bye"],
    [
      "with parentheses in the address",
      "Hi ![a cat](https://pictures.example/a_(1).png) bye",
      "Hi a cat bye",
    ],
    ["by reference", `Hi ![a cat][p] bye\n\n[p]: ${PIC}`, "Hi a cat bye"],
    [
      "by collapsed reference",
      `Hi ![a cat][] bye\n\n[a cat]: ${PIC}`,
      "Hi a cat bye",
    ],
    [
      "by shortcut reference",
      `Hi ![a cat] bye\n\n[a cat]: ${PIC}`,
      "Hi a cat bye",
    ],
    ["without alt text", `Hi ![](${PIC}) bye`, "Hi  bye"],
    ["with emphasis in the alt text", `![a *cat*](${PIC})`, "a *cat*"],
    [
      "in a heading, a list, a quote and a table",
      `# T ![h](${PIC})\n\n- ![l](${PIC})\n\n> ![q](${PIC})\n\n| a |\n|---|\n| ![c](${PIC}) t |\n`,
      "# T h\n\n- l\n\n> q\n\n| a |\n|---|\n| c t |\n",
    ],
  ])("turns a picture %s into its alt text", (_kind, input, expected) => {
    expect(picturesAsAltText(input)).toBe(expected);
  });

  it("keeps links, a reference a link uses, and drops the one only a picture used", () => {
    const input = `[site][s] and ![cat][p]\n\n[s]: https://site.example\n[p]: ${PIC}`;

    expect(picturesAsAltText(input)).toBe(
      "[site][s] and cat\n\n[s]: https://site.example",
    );
  });

  it("keeps the label of a link that held a picture", () => {
    expect(picturesAsAltText(`[![logo](${PIC})](https://site.example)`)).toBe(
      "[logo](https://site.example)",
    );
  });

  it("drops a link that is empty once its picture is gone", () => {
    expect(
      picturesAsAltText(`See [![](${PIC})](https://site.example) now`),
    ).toBe("See  now");
  });

  it("keeps code, escaped pictures and unusual forms as they are", () => {
    const input = [
      "`![code](a.png)`",
      "```\n![fenced](a.png)\n```",
      "\\![escaped](a.png)",
      `<img src="${PIC}" alt="html">`,
      "![unfinished](a.png",
      "![no definition][missing]",
    ].join("\n\n");

    expect(picturesAsAltText(input)).toBe(input);
  });

  it("keeps the text around pictures letter for letter", () => {
    const input = `  Dear  *Sam*,\t\n\n1. one ![a](${PIC})\n2. two\n\n    indented\n\nBye  \n`;

    expect(picturesAsAltText(input)).toBe(input.replace(`![a](${PIC})`, "a"));
  });

  it.each([
    ["a list item", `- a\n  ![x](${PIC})\n  b`, "- a\n  x\n  b"],
    ["a quote", `> a\n> ![x](${PIC})`, "> a\n> x"],
    ["a numbered item", `1. a\n   ![x][p]\n\n[p]: ${PIC}`, "1. a\n   x"],
    [
      "a table cell with an escaped bar",
      `| a |\n|---|\n| ![z](${PIC}) \\| t |\n`,
      "| a |\n|---|\n| z \\| t |\n",
    ],
    ["code before it", `\`![a](${PIC})\` ![b](${PIC})`, `\`![a](${PIC})\` b`],
    ["a picture in alt text", `![![in](${PIC})](${PIC})`, "in"],
  ])("finds a picture in %s", (_kind, input, expected) => {
    expect(picturesAsAltText(input)).toBe(expected);
  });

  it("takes a picture out of a quote together with its definition", () => {
    const input = `> a\n> ![x][p]\n\n[p]: ${PIC}`;

    expect(picturesAsAltText(input)).toBe("> a\n> x");
  });

  it("keeps whitespace after the text and mixed line endings", () => {
    expect(picturesAsAltText(`![x][p] hi\n\n[p]: ${PIC}\n\nBye  \n\n`)).toBe(
      "x hi\n\n\n\nBye  \n\n",
    );
    expect(picturesAsAltText(`a\r\n![x](${PIC})\nb\rc`)).toBe("a\r\nx\nb\rc");
  });

  it.each([
    ["complete pictures", "![a](u) "],
    ["pictures in a quote", "> word ![a](u)\n"],
    ["emphasis before a picture", "*![a](u)"],
  ])("reads long texts of %s in time that grows with the length", (_kind, piece) => {
    expect(timeRatio(piece, 24_000, 240_000)).toBeLessThan(10 * 4);
  });

  it("reads time that grows evenly with the length", () => {
    expect(timeRatio("word ![a](u)\n", 8000, 16_000 * 13)).toBeLessThan(
      ((16_000 * 13) / 8000) * 4,
    );
  });

  it("keeps CRLF line endings", () => {
    expect(picturesAsAltText(`Hi\r\n![cat](${PIC})\r\nbye\r\n`)).toBe(
      "Hi\r\ncat\r\nbye\r\n",
    );
  });

  it("returns text without pictures as it was", () => {
    const input = "Plain *text*, a [link](https://site.example) and a ! mark.";
    expect(picturesAsAltText(input)).toBe(input);
  });

  it.each([
    "![",
    "![a](",
    "<a ",
    "<img ",
  ])("reads 1 MB of %s in time that grows with the length", (piece) => {
    expect(timeRatio(piece, 25_000, 1_000_000)).toBeLessThan(40 * 4);
  });
});

function timeRatio(piece: string, shortLength: number, longLength: number) {
  const short = piece.repeat(Math.ceil(shortLength / piece.length));
  const long = piece.repeat(Math.ceil(longLength / piece.length));
  picturesAsAltText(short);

  const shortTime = measure(short);
  return measure(long) / Math.max(shortTime, 1);
}

function measure(input: string) {
  const start = performance.now();
  picturesAsAltText(input);
  return performance.now() - start;
}

describe("picturesAsAltText past the depth limit", () => {
  it("shows pictures nested 100 deep as text with no picture mark left", () => {
    const depth = 100;
    const input = `${"![".repeat(depth)}core${"](u)".repeat(depth)}`;

    const output = picturesAsAltText(input);

    expect(output).toBe("core");
  });

  it("keeps the text around pictures nested past the limit", () => {
    const depth = 60;
    const input = `${"![a ".repeat(depth)}core${" b](u)".repeat(depth)}`;

    const output = picturesAsAltText(input);

    expect(output).not.toContain("![");
    expect(output).not.toContain("](u)");
    expect(output).toContain("core");
  });

  it("shows pictures in links nested past the limit as text", () => {
    const depth = 60;
    const input = `${"[".repeat(depth)}![alt](https://pictures.example/a.png)${"](https://link.example/x)".repeat(depth)}`;

    const output = picturesAsAltText(input);

    expect(output).not.toContain("![");
    expect(output).not.toContain("pictures.example");
    expect(output).toContain("alt");
  });
});
