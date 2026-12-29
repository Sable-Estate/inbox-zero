import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const css = readFileSync(join(import.meta.dirname, "globals.css"), "utf8");

// The light palettes: the app's own and the one the Mail route switches to.
const LIGHT_BLOCKS = [
  { name: "app", opening: "  :root {" },
  { name: "mail", opening: '  :root[data-theme="mail"]:not(.dark),' },
];
const SURFACES = [
  "--background",
  "--muted",
  "--secondary",
  "--accent",
  "--card",
  "--popover",
  "--sidebar-background",
  "--sidebar-accent",
];

describe("pale text colour in light mode", () => {
  it.each(
    LIGHT_BLOCKS,
  )("reaches 4.5:1 on every surface of the $name palette", ({ opening }) => {
    const tokens = readBlock(opening);
    const text = hsl(tokens["--muted-foreground"]);
    for (const surface of SURFACES) {
      if (!tokens[surface]) continue;
      const ratio = contrast(text, hsl(tokens[surface]));
      expect(ratio, `${surface} ${tokens[surface]}`).toBeGreaterThanOrEqual(
        4.5,
      );
    }
  });
});

function readBlock(opening: string) {
  const start = css.indexOf(opening);
  if (start < 0) throw new Error(`No block opens with ${opening}`);
  const body = css.slice(css.indexOf("{", start) + 1, css.indexOf("}", start));
  const tokens: Record<string, string> = {};
  for (const match of body.matchAll(/(--[\w-]+):\s*([^;]+);/g)) {
    tokens[match[1]] = match[2].replace(/\/\*.*?\*\//g, "").trim();
  }
  return tokens;
}

function hsl(value: string): [number, number, number] {
  const [h, s, l] = value
    .split(/\s+/)
    .map((part) => Number.parseFloat(part)) as [number, number, number];
  const sat = s / 100;
  const light = l / 100;
  const k = (n: number) => (n + h / 30) % 12;
  const a = sat * Math.min(light, 1 - light);
  const channel = (n: number) =>
    light - a * Math.max(-1, Math.min(k(n) - 3, 9 - k(n), 1));
  return [channel(0), channel(8), channel(4)];
}

function luminance([r, g, b]: [number, number, number]) {
  const linear = (c: number) =>
    c <= 0.039_28 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
}

function contrast(a: [number, number, number], b: [number, number, number]) {
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (light + 0.05) / (dark + 0.05);
}
