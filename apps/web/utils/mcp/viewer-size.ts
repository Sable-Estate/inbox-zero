/** No tool of the viewer answers with more characters than this. */
export const MAX_ANSWER_CHARS = 95_000;

/**
 * Cuts the longest texts of an answer until it fits, so a very long mail
 * cannot push an answer past the limit.
 */
export function fitToLimit<T>(payload: T, limit = MAX_ANSWER_CHARS): T {
  let current = payload;
  for (let round = 0; round < 60; round += 1) {
    if (JSON.stringify(current).length <= limit) return current;
    const longest = findLongestString(current);
    if (!longest || longest.length < 200) break;
    current = cutString(current, longest, Math.floor(longest.length * 0.6));
  }
  return current;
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
    if (typeof node === "string")
      if (!done && node === target) {
        done = true;
        return node.slice(0, length);
      } else return node;
    if (Array.isArray(node)) return node.map(visit);
    if (node && typeof node === "object")
      return Object.fromEntries(
        Object.entries(node).map(([key, item]) => [key, visit(item)]),
      );
    return node;
  };
  return visit(value) as T;
}
