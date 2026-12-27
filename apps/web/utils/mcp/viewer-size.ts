import { readableData } from "@/utils/ai/content-sanitizer";

/** No tool of the viewer answers with more characters than this, text and data together. */
export const MAX_ANSWER_CHARS = 95_000;

/** How many characters an answer takes as the viewer's tools count it: the data and its readable text together. */
export function answerSize(value: unknown): number {
  return (
    JSON.stringify(value).length +
    JSON.stringify(
      readableData(value as Record<string, unknown>, {
        dropKeys: ["html", "dataBase64"],
        htmlKeys: ["description"],
      }),
    ).length
  );
}

/**
 * Makes an answer fit: the longest texts are cut first, then the longest list
 * is halved. `measure` says how many characters the answer will take, so the
 * data part and the text part can be counted together.
 */
export function fitToLimit<T>(
  payload: T,
  limit = MAX_ANSWER_CHARS,
  measure: (value: T) => number = (value) => JSON.stringify(value).length,
): { value: T; truncated: boolean } {
  let current = payload;
  for (let round = 0; round < 80; round += 1) {
    if (measure(current) <= limit)
      return { value: current, truncated: round > 0 };
    const longest = findLongestString(current);
    if (longest && longest.length >= 200) {
      current = cutString(current, longest, Math.floor(longest.length * 0.6));
      continue;
    }
    const halved = halveLongestList(current);
    if (!halved) break;
    current = halved;
  }
  return { value: current, truncated: true };
}

function findLongestString(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return pickLongest(value.map(findLongestString));
  if (value && typeof value === "object")
    return pickLongest(Object.values(value).map(findLongestString));
  return null;
}

function pickLongest(values: (string | null)[]) {
  return values.reduce<string | null>(
    (best, item) =>
      item !== null && (best === null || item.length > best.length)
        ? item
        : best,
    null,
  );
}

function cutString<T>(value: T, target: string, length: number): T {
  let done = false;
  const visit = (node: unknown): unknown => {
    if (typeof node === "string") {
      if (done || node !== target) return node;
      done = true;
      return node.slice(0, length);
    }
    if (Array.isArray(node)) return node.map(visit);
    if (node && typeof node === "object")
      return Object.fromEntries(
        Object.entries(node).map(([key, item]) => [key, visit(item)]),
      );
    return node;
  };
  return visit(value) as T;
}

function halveLongestList<T>(value: T): T | null {
  let longest = 1;
  const find = (node: unknown) => {
    if (Array.isArray(node)) {
      longest = Math.max(longest, node.length);
      for (const item of node) find(item);
    } else if (node && typeof node === "object")
      for (const item of Object.values(node)) find(item);
  };
  find(value);
  if (longest < 2) return null;
  let done = false;
  const visit = (node: unknown): unknown => {
    if (Array.isArray(node)) {
      if (!done && node.length === longest) {
        done = true;
        return node.slice(0, Math.ceil(node.length / 2));
      }
      return node.map(visit);
    }
    if (node && typeof node === "object")
      return Object.fromEntries(
        Object.entries(node).map(([key, item]) => [key, visit(item)]),
      );
    return node;
  };
  return visit(value) as T;
}
