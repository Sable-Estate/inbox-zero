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
    [
      "a blank quoted line",
      `> Hi\n>\n> [a]: ${PIC}\n>\n> ![a]`,
      "> Hi\n>\n> \n>\n> a",
    ],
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
  ])("reads long texts of %s in under a second", (_kind, piece) => {
    const input = piece.repeat(Math.floor(240_000 / piece.length));

    const start = performance.now();
    picturesAsAltText(input);

    expect(performance.now() - start).toBeLessThan(1000);
  });

  it("reads time that grows evenly with the length", () => {
    const time = (pictures: number) => {
      const input = "word ![a](u)\n".repeat(pictures);
      const start = performance.now();
      picturesAsAltText(input);
      return performance.now() - start;
    };
    time(1000);

    expect(time(16_000)).toBeLessThan(Math.max(time(8000) * 6, 200));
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

describe("picturesAsAltText in formatted answers", () => {
  const pictures = (count: number, cell: (n: number) => string) =>
    Array.from({ length: count }, (_, n) => cell(n));

  it("takes every picture out of a table, a quote and a list of 50,000 characters", () => {
    const filler = (size: number) => "word ".repeat(Math.floor(size / 5));
    const tableRows = pictures(
      50,
      (n) => `| **b${n}** ${filler(900)} | ![t${n}](${PIC}) |`,
    ).join("\n");
    const table = `| a | b |\n|---|---|\n${tableRows}\n`;
    const quote = `${pictures(50, (n) => `> **b${n}** ${filler(900)} ![q${n}](${PIC})\n>\n`).join("")}`;
    const list = pictures(
      50,
      (n) => `- **b${n}** ${filler(900)} ![l${n}](${PIC})\n`,
    ).join("");

    for (const [prefix, input] of [
      ["t", table],
      ["q", quote],
      ["l", list],
    ]) {
      const output = picturesAsAltText(input);
      expect(input.length).toBeGreaterThan(45_000);
      expect(output).not.toContain("![");
      expect(output).toBe(
        input.replace(
          new RegExp(
            `!\\[(${prefix}\\d+)\\]\\(${PIC.replace(/[.]/g, "\\.")}\\)`,
            "g",
          ),
          "$1",
        ),
      );
    }
  });

  it("keeps code after a quote mark or a list mark", () => {
    const input = `> \`\`\`\n> ![a](${PIC})\n> \`\`\`\n\n- ~~~\n  ![b](${PIC})\n  ~~~\n\n![c](${PIC})`;

    expect(picturesAsAltText(input)).toBe(input.replace(`![c](${PIC})`, "c"));
  });

  it("takes a data address of 150,000 characters", () => {
    const data = `data:image/png;base64,${"A".repeat(150_000)}`;

    expect(picturesAsAltText(`x ![d](${data}) y`)).toBe("x d y");
  });

  it("keeps a picture with an alt text over 1,000 characters as written", () => {
    const input = `![${"a".repeat(1100)}](${PIC})`;

    expect(picturesAsAltText(input)).toBe(input);
  });
});

describe("picturesAsAltText around code and definitions", () => {
  const after = `\n\nafter ![a](${PIC})`;

  it.each([
    ["a fence in a nested list", "- a\n  - ```\n    code\n    ```"],
    ["a fence in a wide list mark", "10. ```\n    code\n    ```"],
    ["a fence that holds a list mark", "```\n- ```\n![a](u)\n```"],
    ["a fence in a quote", "> ```\n> code\n> ```"],
    ["a fence in a quote that ends", "> ```\n> code"],
  ])("closes %s where it closes", (_kind, code) => {
    const output = picturesAsAltText(code + after);

    expect(output).toBe(code + after.replace(`![a](${PIC})`, "a"));
  });

  it("keeps a definition a text link still uses", () => {
    const input = "[text][n] [![](u)][n] ![p][n]\n\n[n]: https://x.example";

    expect(picturesAsAltText(input)).toBe(
      "[text][n]  p\n\n[n]: https://x.example",
    );
  });

  it("keeps an escaped backtick from opening code", () => {
    expect(picturesAsAltText(`Use \\\` here ![a](${PIC}) and \` there`)).toBe(
      "Use \\` here a and ` there",
    );
  });

  it("keeps a line that only looks like a definition", () => {
    const input = '[a]: note "quoted" words follow\n\n![a]';

    expect(picturesAsAltText(input)).toBe(input);
  });
});

describe("picturesAsAltText on made-up answers", () => {
  it("changes nothing outside pictures and their definitions", () => {
    const random = seeded(20_261_226);
    const pick = <T>(items: T[]) => items[Math.floor(random() * items.length)];
    const words = [
      "alpha",
      "beta",
      "**bold**",
      "_it_",
      "[link](https://site.example)",
      "x",
    ];
    const sentence = () =>
      Array.from({ length: 1 + Math.floor(random() * 8) }, () =>
        pick(words),
      ).join(" ");
    const marker = (n: number) => `PICTURE${n}END`;

    for (let text = 0; text < 300; text++) {
      let counter = 0;
      const picture = () => {
        const n = counter++;
        return pick([
          `![${marker(n)}](${PIC})`,
          `![${marker(n)}](<${PIC}> "t")`,
          `![${marker(n)}](${PIC} 'x')`,
        ]);
      };
      const blocks = Array.from(
        { length: 2 + Math.floor(random() * 8) },
        () => {
          const kind = Math.floor(random() * 7);
          if (kind === 0) return `${sentence()} ${picture()} ${sentence()}`;
          if (kind === 1)
            return `- ${sentence()}\n- ${picture()} ${sentence()}`;
          if (kind === 2) return `> ${sentence()} ${picture()}`;
          if (kind === 3)
            return `| a | b |\n|---|---|\n| ${sentence()} | ${picture()} |`;
          if (kind === 4)
            return `\`\`\`\n![code](${PIC})\n${sentence()}\n\`\`\``;
          if (kind === 5)
            return `${sentence()} \`![inline](${PIC})\` ${sentence()}`;
          return sentence();
        },
      );
      const eol = pick(["\n", "\r\n"]);
      const input = blocks.join(`${eol}${eol}`);

      const expected = input.replace(
        /!\[(PICTURE\d+END)\]\((?:<[^>]*>|[^\s)]*)(?: (?:"t"|'x'))?\)/g,
        "$1",
      );
      expect(picturesAsAltText(input), input).toBe(expected);
    }
  });
});

function seeded(seed: number) {
  let state = seed;
  return () => {
    state = (state * 1_664_525 + 1_013_904_223) % 4_294_967_296;
    return state / 4_294_967_296;
  };
}

describe("picturesAsAltText definitions under text", () => {
  it("reads a line under a paragraph line as text", () => {
    const text = "Notes\n[a]: see-below\n\n![a]";
    expect(picturesAsAltText(text)).toBe(text);
  });

  it("keeps text after an indented paragraph of a list item", () => {
    const text = `- one\n\n    para\n[a]: ${PIC}\n\n![a]`;
    expect(picturesAsAltText(text)).toBe(text);
  });

  it("measures a list item in a quote from the end of the quote marks", () => {
    expect(
      picturesAsAltText(`> - a\n>\n>       code\n> [a]: ${PIC}\n> ![a]`),
    ).toBe("> - a\n>\n>       code\n> \n> a");
  });

  it("measures a quote inside a list item from the line start", () => {
    const text = `- > a\n\n    text\n[x]: ${PIC}\n![x]`;
    expect(picturesAsAltText(text)).toBe(text);
  });

  it("takes a definition after code inside a list item", () => {
    expect(picturesAsAltText(`- a\n\n      code\n[a]: ${PIC}\n![a]`)).toBe(
      "- a\n\n      code\n\na",
    );
    expect(picturesAsAltText(`1. a\n\n        code\n[a]: ${PIC}\n![a]`)).toBe(
      "1. a\n\n        code\n\na",
    );
  });

  it("reads a line less than four columns past the item's text as the item's own", () => {
    const text = `1. a\n\n      para\n[a]: ${PIC}\n\n![a]`;
    expect(picturesAsAltText(text)).toBe(text);
  });

  it.each([
    ["the start of the text", `[a]: ${PIC}\n![a]`, "\na"],
    ["a blank line", `Notes\n\n[a]: ${PIC}\n\n![a]`, "Notes\n\n\n\na"],
    ["another definition", `[b]: x\n[a]: ${PIC}\n![a]`, "[b]: x\n\na"],
    ["a heading", `# Notes\n[a]: ${PIC}\n![a]`, "# Notes\n\na"],
    ["a rule", `---\n[a]: ${PIC}\n![a]`, "---\n\na"],
    ["a code block", "```\ncode\n```\n[a]: x\n![a]", "```\ncode\n```\n\na"],
    ["an indented code line", `    code\n[a]: ${PIC}\n![a]`, "    code\n\na"],
    ["a quote start", `Notes\n> [a]: ${PIC}\n> ![a]`, "Notes\n> \n> a"],
    ["a list item", `- one\n- [a]: ${PIC}\n\n![a]`, "- one\n- \n\na"],
  ])("takes a definition after %s", (_name, text, expected) => {
    expect(picturesAsAltText(text)).toBe(expected);
  });
});

describe("picturesAsAltText when the last definition goes", () => {
  it("keeps the blanks at the end of the line before", () => {
    expect(picturesAsAltText(`![a]  \n\n[a]: ${PIC}`)).toBe("a  ");
    expect(picturesAsAltText(`Hi ![a]  \n\n[a]: ${PIC}\n`)).toBe("Hi a  ");
    expect(picturesAsAltText(`![a]\t\n\n[a]: ${PIC}`)).toBe("a\t");
  });

  it("takes the line breaks that led to the definition", () => {
    expect(picturesAsAltText(`![a]\n\n[a]: ${PIC}`)).toBe("a");
    expect(picturesAsAltText(`- ![a]\n\n[a]: ${PIC}`)).toBe("- a");
  });
});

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
