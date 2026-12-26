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
  ])("takes 1 MB of %s in under a second", (piece) => {
    const input = piece.repeat(Math.floor(1_000_000 / piece.length));

    const start = performance.now();
    picturesAsAltText(input);

    expect(performance.now() - start).toBeLessThan(1000);
  });
});
