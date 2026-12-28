import { describe, expect, it } from "vitest";
import { fastestCpuTimesMs } from "@/__tests__/helpers/cpu-time";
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
const LENGTHS = [30_000, 249_000, 1_000_000];

describe("picturesAsAltText time", () => {
  const cases = UNITS.flatMap((unit) =>
    LENGTHS.flatMap((length) => [
      [unit, length, "one line", unit],
      [unit, length, "line breaks", `${unit}\n`],
    ]),
  ) as [string, number, string, string][];

  it.each(
    cases,
  )("reads %j to %i characters on %s fast", (_unit, length, _kind, piece) => {
    const input = piece
      .repeat(Math.ceil(length / piece.length))
      .slice(0, length);
    const quarter = input.slice(0, length / 4);

    const [fullTime, quarterTime] = fastestCpuTimesMs([
      () => picturesAsAltText(input),
      () => picturesAsAltText(quarter),
    ]);

    // Four times the input takes four times as long when the work is linear
    // and sixteen times when it is quadratic.
    expect(fullTime / quarterTime).toBeLessThan(8);
    // The target is 400 ms to 1 MB; five times that.
    if (length > 500_000) expect(fullTime).toBeLessThan(2000);
  });

  it("still replaces 50 pictures in a 50,000 character answer", () => {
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
