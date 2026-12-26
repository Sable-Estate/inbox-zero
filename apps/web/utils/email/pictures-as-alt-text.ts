import * as he from "he";

const DEFINITION_LINE = /^ {0,3}\[([^\]\n]+)\]:[ \t]*\S.*\r?$/;
const HTML_ALT = /(?:^|[\s"'/])alt\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i;
const HTML_PICTURE_START = /<img(?=[\s/>])/gi;
const HTML_PICTURE_WRAPPER = /<\/?picture\b[^>]*>|<source\b[^>]*>/gi;
const EMPTY_MARKDOWN_LINK = /\[\s*\]\((?:[^()\s]|\([^()]*\))*\)/g;
const EMPTY_REFERENCE_LINK = /\[\s*\]\[([^\]\n]*)\]/g;
const EMPTY_HTML_LINK = /<a\b[^>]*>\s*<\/a>/gi;
const MAX_PASSES = 5;

type Mode = "text" | "html";

/**
 * Shows each picture as its alt text, in markdown and in HTML. `text` is for
 * text that is escaped afterwards; `html` is for text that is already HTML.
 */
export function picturesAsAltText(input: string, mode: Mode): string {
  let current = input;
  // Taking one picture out can join the text around it into a new one.
  for (let pass = 0; pass < MAX_PASSES; pass++) {
    const next = replacePictures(current, mode);
    if (next === current) return next;
    current = next;
  }
  return current;
}

function replacePictures(input: string, mode: Mode) {
  const definitions = findDefinitions(input);
  const usedDefinitions = new Set<string>();
  let replaced = 0;

  const showAlt = (alt: string) => {
    replaced++;
    return mode === "html"
      ? alt.replace(/</g, "&lt;").replace(/>/g, "&gt;")
      : alt;
  };

  let result = replaceMarkdownPictures(input, definitions, (alt, label) => {
    if (label !== undefined) usedDefinitions.add(label);
    return showAlt(alt);
  });

  result = replaceHtmlPictures(result, (tag) => {
    const match = HTML_ALT.exec(tag);
    const raw = match?.[1] ?? match?.[2] ?? match?.[3] ?? "";
    return showAlt(mode === "html" ? raw : he.decode(raw));
  });

  result = result.replace(HTML_PICTURE_WRAPPER, "");
  if (!replaced) return result;

  result = result
    .replace(EMPTY_MARKDOWN_LINK, "")
    .replace(EMPTY_REFERENCE_LINK, (_link, label: string) => {
      if (label) usedDefinitions.add(normalizeLabel(label));
      return "";
    })
    .replace(EMPTY_HTML_LINK, "");

  return removeUnusedDefinitions(result, usedDefinitions);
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
  const body = lines
    .filter((line) => !DEFINITION_LINE.test(line))
    .join("\n")
    .toLowerCase();

  const kept = lines.filter((line) => {
    const label = DEFINITION_LINE.exec(line)?.[1];
    if (!label) return true;
    const normalized = normalizeLabel(label);
    return !used.has(normalized) || body.includes(`[${normalized}]`);
  });

  return kept.length === lines.length
    ? input
    : kept.join("\n").replace(/\s+$/, "");
}

function replaceHtmlPictures(input: string, onTag: (tag: string) => string) {
  let output = "";
  let index = 0;

  HTML_PICTURE_START.lastIndex = 0;
  let match = HTML_PICTURE_START.exec(input);
  while (match) {
    const end = findHtmlTagEnd(input, match.index);
    if (end === -1) break;

    output +=
      input.slice(index, match.index) +
      onTag(input.slice(match.index, end + 1));
    index = end + 1;
    HTML_PICTURE_START.lastIndex = index;
    match = HTML_PICTURE_START.exec(input);
  }

  return output + input.slice(index);
}

// A quote only opens a value right after `=`, as a browser reads a tag.
function findHtmlTagEnd(input: string, from: number) {
  for (let index = from; index < input.length; index++) {
    const character = input[index];
    if (character === ">") return index;
    if (character !== "=") continue;

    let valueStart = index + 1;
    while (/\s/.test(input[valueStart] ?? "")) valueStart++;
    const quote = input[valueStart];
    if (quote !== '"' && quote !== "'") continue;

    const close = input.indexOf(quote, valueStart + 1);
    if (close === -1) return -1;
    index = close;
  }
  return -1;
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
    if (start === -1) break;

    if (input[start - 1] === "\\") {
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

function skipSpaces(input: string, from: number) {
  let index = from;
  while (input[index] === " " || input[index] === "\n") index++;
  return index;
}

function findInlineEnd(input: string, from: number) {
  let index = skipSpaces(input, from);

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

  index = skipSpaces(input, index);
  const opener = input[index];
  if (opener === '"' || opener === "'" || opener === "(") {
    const closer = opener === "(" ? ")" : opener;
    const close = findTitleEnd(input, index + 1, closer);
    if (close === -1) return -1;
    index = skipSpaces(input, close + 1);
  }

  return input[index] === ")" ? index : -1;
}

function findTitleEnd(input: string, from: number, closer: string) {
  for (let index = from; index < input.length; index++) {
    if (input[index] === "\\") index++;
    else if (input[index] === closer) return index;
  }
  return -1;
}
