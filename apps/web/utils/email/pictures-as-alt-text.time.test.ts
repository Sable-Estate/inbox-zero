import { describe, expect, it } from "vitest";
import { picturesAsAltText } from "./pictures-as-alt-text";

const UNITS = [
  "![a](",
  "![a](<",
  "*![a](u) ",
  "[a](",
  "![",
  "![[",
  "![a][",
  "`![",
  "> ![a](u",
  "[![a](u)](",
  "- a line\n",
  "- [ ] a\n",
  "> a\nb\n",
  "- ![a](u)\n",
  "| a | b |\n",
  "    a\n",
  "_a ",
  "**a ",
  "*a **b ",
  "~~a ",
  "1. ",
  ">",
  "[a]: u\n",
  '![a](u "',
];
const SHORT = 20_000;
const LONG = 1_000_000;

describe("picturesAsAltText time", () => {
  const cases = UNITS.flatMap((unit) => [
    [unit, "one line", unit],
    [unit, "line breaks", `${unit}\n`],
  ]) as [string, string, string][];

  it.each(
    cases,
  )("reads %j on %s in time that grows with the length", (_unit, _kind, piece) => {
    const short = textOf(piece, SHORT);
    const long = textOf(piece, LONG);

    picturesAsAltText(short);
    const shortTime = measure(short);
    const longTime = measure(long);

    // Linear time is 50 times; four times that leaves room for noise.
    const ratio = longTime / Math.max(shortTime, 1);
    expect(ratio).toBeLessThan((LONG / SHORT) * 4);
  });

  it("replaces 50 pictures in a 50,000 character answer", () => {
    const paragraph = `${"Some words here. ".repeat(40)}![cat](https://pictures.example/a.png) end.\n\n`;
    const input = paragraph.repeat(50);
    const output = picturesAsAltText(input.padEnd(50_000, "x"));

    expect(output).not.toContain("![");
    expect(output.split("cat").length - 1).toBe(50);
  });

  it("replaces every picture in lines of one paragraph, and in a long address", () => {
    const lines = `${"Some words here. ".repeat(5)}![cat](https://pictures.example/a.png)\n`;
    const bare = "![cat](https://pictures.example/a.png)\n";
    const signed = `![cat](https://pictures.example/${"k".repeat(4000)})`;

    for (const input of [lines.repeat(50), bare.repeat(150), signed]) {
      expect(picturesAsAltText(input)).not.toContain("![");
    }
  });

  it("replaces a picture in a text with a deeply nested quote after it", () => {
    const input = `![a](u)\n\n${">".repeat(2000)}`;

    expect(picturesAsAltText(input)).toBe(`a\n\n${">".repeat(2000)}`);
  });
});

function textOf(piece: string, length: number) {
  return piece.repeat(Math.ceil(length / piece.length)).slice(0, length);
}

function measure(input: string) {
  const start = performance.now();
  picturesAsAltText(input);
  return performance.now() - start;
}
