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
  '![a](u "',
];
const LENGTHS = [30_000, 120_000, 249_000];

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

    const start = performance.now();
    picturesAsAltText(input);

    expect(performance.now() - start).toBeLessThan(1000);
  });

  it("still replaces 50 pictures in a 50,000 character answer", () => {
    const paragraph = `${"Some words here. ".repeat(40)}![cat](https://pictures.example/a.png) end.\n\n`;
    const input = paragraph.repeat(50);
    const output = picturesAsAltText(input.padEnd(50_000, "x"));

    expect(output).not.toContain("![");
    expect(output.split("cat").length - 1).toBe(50);
  });
});
