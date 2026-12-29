import { describe, expect, it } from "vitest";
import { cpuTimeMs } from "@/__tests__/helpers/cpu-time";
import { stripAssistantMarkup } from "@/utils/outputs/sanitize-text";

const SIZE = 200_000;
const SPLIT = 16;
const RUNS = 5;
const MIN_SAMPLE_MS = 10;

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

// One long text against the same characters in 16 short texts: straight growth
// takes about the same time, quadratic growth about 16 times as long. Processor
// time does not count the wait for a busy processor.
describe("stripAssistantMarkup time", () => {
  for (const [name, build] of Object.entries(forms)) {
    it(`is linear for ${name}`, () => {
      const long = build(SIZE);
      const short = build(SIZE / SPLIT);
      const callsLong = () => stripAssistantMarkup(long);
      const callsShort = () => {
        for (let i = 0; i < SPLIT; i++) stripAssistantMarkup(short);
      };

      const repeat = repeatsForSample(callsLong, callsShort);
      let bestLong = Number.POSITIVE_INFINITY;
      let bestShort = Number.POSITIVE_INFINITY;
      for (let run = 0; run < RUNS; run++) {
        bestLong = Math.min(bestLong, cpuTime(callsLong, repeat));
        bestShort = Math.min(bestShort, cpuTime(callsShort, repeat));
      }

      console.info(
        `${name}: long ${(bestLong / repeat).toFixed(2)} ms, short ${(bestShort / repeat).toFixed(2)} ms`,
      );
      expect(bestLong).toBeLessThanOrEqual(4 * bestShort);
      expect(bestLong / repeat).toBeLessThan(200);
    }, 60_000);
  }
});

function fill(unit: string, length: number) {
  return unit.repeat(Math.ceil(length / unit.length)).slice(0, length);
}

function cpuTime(work: () => void, repeat: number) {
  const start = cpuTimeMs();
  for (let i = 0; i < repeat; i++) work();
  return cpuTimeMs() - start;
}

function repeatsForSample(a: () => void, b: () => void) {
  let repeat = 1;
  while (
    Math.min(cpuTime(a, repeat), cpuTime(b, repeat)) < MIN_SAMPLE_MS &&
    repeat < 4096
  ) {
    repeat *= 2;
  }
  return repeat;
}
