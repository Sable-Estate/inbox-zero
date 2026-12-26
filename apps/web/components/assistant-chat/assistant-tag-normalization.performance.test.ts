import { describe, expect, it } from "vitest";
import { stripAssistantMarkup } from "@/utils/outputs/sanitize-text";

const SIZE = 200_000;
const RUNS = 9;

const forms: Record<string, (length: number) => string> = {
  "unterminated tags": (n) => fill("<email ", n),
  "unterminated tags with attributes": (n) => fill('<email id="a" ', n),
  "unterminated double quotes": (n) => fill('<email id="', n),
  "unterminated single quotes": (n) => fill("<email id='", n),
  "unterminated smart quotes": (n) => fill("<email id=“", n),
  "many opening brackets": (n) => "<".repeat(n),
  "many opening brackets before a tag name": (n) => fill("<<email ", n),
  "nested tags": (n) => fill("<email-detail <rule-suggestion ", n),
  "crossed tags": (n) => fill("<emails><email id=1></emails></email>", n),
  "closing tags": (n) => fill("</email ", n),
  "long whitespace in a tag": (n) => `<email${" ".repeat(n)}`,
  "long whitespace before a self-closing end": (n) =>
    `<email${" ".repeat(n)}/> text`,
  "long whitespace before line breaks": (n) => `a${" ".repeat(n)}b\n`,
  "entity-escaped tags": (n) => fill("&lt;email ", n),
  "entity-escaped quotes": (n) => fill("&lt;email id=&quot;", n),
  "backslash-escaped tags": (n) => fill("\\<email ", n),
  "complete tags": (n) => fill('<email id="a"/> text\n', n),
};

describe("stripAssistantMarkup time", () => {
  for (const [name, build] of Object.entries(forms)) {
    it(`is linear for ${name}`, () => {
      const half = bestTime(build(SIZE / 2));
      const full = bestTime(build(SIZE));

      expect(full).toBeLessThan(200);
      // The small floor keeps timer noise on very fast runs from failing the ratio.
      expect(full).toBeLessThanOrEqual(3 * Math.max(half, 10));
    }, 60_000);
  }
});

function fill(unit: string, length: number) {
  return unit.repeat(Math.ceil(length / unit.length)).slice(0, length);
}

function bestTime(text: string) {
  let best = Number.POSITIVE_INFINITY;
  for (let run = 0; run < RUNS; run++) {
    const start = performance.now();
    stripAssistantMarkup(text);
    best = Math.min(best, performance.now() - start);
  }
  return best;
}
