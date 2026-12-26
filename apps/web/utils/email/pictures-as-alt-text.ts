import * as he from "he";
import { escapeHtml } from "@/utils/string";

const DEFINITION_LINE = /^ {0,3}\[([^\]\n]+)\]:[ \t]*\S.*$/;
const HTML_PICTURE_TAG = /<img\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi;
const HTML_ALT = /\balt\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i;
const HTML_PICTURE_WRAPPER = /<\/?picture\b[^>]*>|<source\b[^>]*>/gi;
const EMPTY_MARKDOWN_LINK = /\[\s*\]\((?:[^()\s]|\([^()]*\))*\)/g;
const EMPTY_HTML_LINK = /<a\b[^>]*>\s*<\/a>/gi;

type Mode = "text" | "html";

/**
 * Shows each picture as its alt text, in markdown and in HTML. `text` is for
 * text that is escaped afterwards; `html` is for text that is already HTML.
 */
export function picturesAsAltText(input: string, mode: Mode): string {
  const definitions = findDefinitions(input);
  const usedDefinitions = new Set<string>();
  let replaced = 0;

  const showAlt = (alt: string) => {
    replaced++;
    return mode === "html" ? escapeHtml(alt) : alt;
  };

  let result = replaceMarkdownPictures(input, definitions, (alt, label) => {
    if (label !== undefined) usedDefinitions.add(label);
    return showAlt(alt);
  });

  result = result.replace(HTML_PICTURE_TAG, (tag) => {
    replaced++;
    const match = HTML_ALT.exec(tag);
    const raw = match?.[1] ?? match?.[2] ?? match?.[3] ?? "";
    if (mode === "html") return raw.replace(/</g, "&lt;").replace(/>/g, "&gt;");
    return he.decode(raw);
  });

  if (!replaced) return input;

  result = result.replace(HTML_PICTURE_WRAPPER, "");
  result = removeUnusedDefinitions(result, usedDefinitions);

  return result.replace(EMPTY_MARKDOWN_LINK, "").replace(EMPTY_HTML_LINK, "");
}

function normalizeLabel(label: string) {
  return label.trim().replace(/\s+/g, " ").toLowerCase();
}

function findDefinitions(input: string) {
  const labels = new Set<string>();
  for (const line of input.split("\n")) {
    const match = DEFINITION_LINE.exec(line);
    if (match?.[1]) labels.add(normalizeLabel(match[1]));
  }
  return labels;
}

function removeUnusedDefinitions(input: string, used: Set<string>) {
  if (!used.size) return input;

  const lines = input.split("\n");
  const body = lines.filter((line) => !DEFINITION_LINE.test(line)).join("\n");
  const stillReferenced = (label: string) =>
    body.toLowerCase().includes(`[${label}]`);

  const kept = lines.filter((line) => {
    const label = DEFINITION_LINE.exec(line)?.[1];
    if (!label) return true;
    const normalized = normalizeLabel(label);
    return !used.has(normalized) || stillReferenced(normalized);
  });

  return kept.length === lines.length
    ? input
    : kept.join("\n").replace(/\s+$/, "");
}

function replaceMarkdownPictures(
  input: string,
  definitions: Set<string>,
  onPicture: (alt: string, label?: string) => string,
) {
  let output = "";
  let index = 0;

  while (index < input.length) {
    const start = input.indexOf("![", index);
    if (start === -1 || input[start - 1] === "\\") {
      if (start === -1) break;
      output += input.slice(index, start + 2);
      index = start + 2;
      continue;
    }

    const altEnd = findClosing(input, start + 1, "[", "]");
    const alt = altEnd === -1 ? "" : input.slice(start + 2, altEnd);
    const picture =
      altEnd === -1 ? null : readPicture(input, altEnd, alt, definitions);
    if (!picture) {
      output += input.slice(index, start + 2);
      index = start + 2;
      continue;
    }

    output += input.slice(index, start) + onPicture(alt, picture.label);
    index = picture.end;
  }

  return output + input.slice(index);
}

function readPicture(
  input: string,
  altEnd: number,
  alt: string,
  definitions: Set<string>,
): { end: number; label?: string } | null {
  const next = input[altEnd + 1];

  if (next === "(") {
    const end = findInlineEnd(input, altEnd + 2);
    return end === -1 ? null : { end: end + 1 };
  }

  if (next === "[") {
    const labelEnd = input.indexOf("]", altEnd + 2);
    if (labelEnd === -1) return null;
    const written = input.slice(altEnd + 2, labelEnd);
    const label = normalizeLabel(written || alt);
    return definitions.has(label) ? { end: labelEnd + 1, label } : null;
  }

  const label = normalizeLabel(alt);
  return definitions.has(label) ? { end: altEnd + 1, label } : null;
}

function findClosing(input: string, open: number, up: string, down: string) {
  let depth = 0;
  for (let index = open; index < input.length; index++) {
    const character = input[index];
    if (character === "\\") {
      index++;
    } else if (character === up) {
      depth++;
    } else if (character === down && --depth === 0) {
      return index;
    }
  }
  return -1;
}

function findInlineEnd(input: string, from: number) {
  let index = from;
  while (input[index] === " " || input[index] === "\n") index++;

  if (input[index] === "<") {
    const close = input.indexOf(">", index);
    if (close === -1 || input.slice(index, close).includes("\n")) return -1;
    index = close + 1;
  } else {
    let depth = 0;
    while (index < input.length) {
      const character = input[index];
      if (character === " " || character === "\n") break;
      if (character === "(") depth++;
      if (character === ")") {
        if (depth === 0) return index;
        depth--;
      }
      index++;
    }
  }

  while (input[index] === " " || input[index] === "\n") index++;
  const quote = input[index];
  if (quote === '"' || quote === "'") {
    const close = input.indexOf(quote, index + 1);
    if (close === -1) return -1;
    index = close + 1;
    while (input[index] === " " || input[index] === "\n") index++;
  }

  return input[index] === ")" ? index : -1;
}
