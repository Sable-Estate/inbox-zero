import { Lexer, type Token, type Tokens } from "marked";

type TokenWithChildren = Token & { tokens?: Token[]; items?: Token[] };

type Edit = { start: number; end: number; text: string; definition?: boolean };

type Walk = {
  source: string;
  cursor: number;
  edits: Edit[];
  replacedImages: Set<string>;
  keptReferences: Set<string>;
  definitions: { start: number; end: number; tag: string }[];
};

// Reading time grows with the length of the text and with how markup is nested.
const MAX_LENGTH = 250_000;
// A paragraph longer than this, or with more brackets, stays as written.
const MAX_PARAGRAPH_LENGTH = 4000;
const MAX_PARAGRAPH_BRACKETS = 200;
// Reading a paragraph costs about its length times its brackets; paragraphs
// past this total in one text stay as written.
const MAX_TOTAL_COST = 20_000_000;
// How far past the end of the previous token the next one may start.
const MAX_GAP = 256;

/**
 * Shows each markdown picture, `![alt](address)` and `![alt][name]`, as its
 * alt text. For text that is escaped afterwards, so nothing else in it loads.
 * Everything around the pictures stays letter for letter.
 */
export function picturesAsAltText(input: string): string {
  if (!input.includes("![") || input.length > MAX_LENGTH) return input;

  const { source, originalOffsets } = normalizeLineEndings(input);
  const walk: Walk = {
    source,
    cursor: 0,
    edits: [],
    replacedImages: new Set(),
    keptReferences: new Set(),
    definitions: [],
  };
  visitAll(lexParagraphs(source), walk);
  if (!walk.edits.length) return input;

  for (const definition of walk.definitions) {
    const stillUsed = walk.keptReferences.has(definition.tag);
    if (walk.replacedImages.has(definition.tag) && !stillUsed) {
      walk.edits.push({ ...definition, text: "", definition: true });
    }
  }

  return applyEdits(input, walk.edits, originalOffsets);
}

function lexParagraphs(source: string) {
  const lexer = new Lexer();
  lexer.blockTokens(source, lexer.tokens);

  let totalCost = 0;
  for (const paragraph of lexer.inlineQueue) {
    const cost = readingCost(paragraph.src);
    if (cost === null || totalCost + cost > MAX_TOTAL_COST) continue;
    totalCost += cost;
    lexer.inlineTokens(paragraph.src, paragraph.tokens);
  }
  return lexer.tokens;
}

function readingCost(paragraph: string) {
  if (paragraph.length > MAX_PARAGRAPH_LENGTH) return null;
  let brackets = 0;
  for (
    let i = paragraph.indexOf("[");
    i !== -1;
    i = paragraph.indexOf("[", i + 1)
  ) {
    brackets++;
  }
  if (brackets > MAX_PARAGRAPH_BRACKETS) return null;
  return paragraph.length * Math.max(brackets, 1);
}

function visitAll(tokens: Token[], walk: Walk) {
  for (const token of tokens) visit(token, walk);
}

function visit(token: Token, walk: Walk) {
  if (token.type === "image") return visitImage(token as Tokens.Image, walk);

  const start = locate(token.raw, walk);

  if (token.type === "def") {
    if (start !== -1) {
      const end = start + token.raw.length;
      walk.definitions.push({ start, end, tag: (token as Tokens.Def).tag });
      walk.cursor = end;
    }
    return;
  }

  if (token.type === "link" && start !== -1) {
    const link = token as Tokens.Link;
    if (hasOnlyBlankPictures(link)) {
      for (const child of link.tokens) {
        walk.replacedImages.add(referenceLabel(child as Tokens.Image) ?? "");
      }
      walk.edits.push({ start, end: start + link.raw.length, text: "" });
      walk.cursor = start + link.raw.length;
      return;
    }
  }
  if (token.type === "link") {
    const label = referenceLabel(token as Tokens.Link);
    if (label) walk.keptReferences.add(label);
  }

  const children = childTokens(token);
  if (start !== -1) walk.cursor = start;
  visitAll(children, walk);

  if (start !== -1) {
    walk.cursor = start + token.raw.length;
  } else if (!children.length) {
    skipLines(token.raw, walk);
  }
}

function visitImage(image: Tokens.Image, walk: Walk) {
  const label = referenceLabel(image);
  const start = locate(image.raw, walk);
  if (start === -1) {
    if (label) walk.keptReferences.add(label);
    return;
  }

  const end = start + image.raw.length;
  walk.edits.push({ start, end, text: altText(image) });
  if (label) walk.replacedImages.add(label);
  walk.cursor = end;
}

function childTokens(token: Token): Token[] {
  if (token.type === "table") {
    const table = token as Tokens.Table;
    const cells = [...table.header, ...table.rows.flat()];
    return cells.flatMap((cell) => cell.tokens);
  }
  const { items, tokens } = token as TokenWithChildren;
  return items ?? tokens ?? [];
}

// A container strips its own markup (`> `, indentation) from what its children
// carry, so a child is found a little after the end of the one before it.
function locate(raw: string, walk: Walk) {
  if (!raw) return -1;
  const { source, cursor } = walk;
  const first = raw.charCodeAt(0);
  const last = Math.min(cursor + MAX_GAP, source.length - raw.length);
  for (let at = cursor; at <= last; at++) {
    if (source.charCodeAt(at) === first && source.startsWith(raw, at)) {
      return at;
    }
  }
  return -1;
}

function skipLines(raw: string, walk: Walk) {
  for (const line of raw.split("\n")) {
    const start = locate(line, walk);
    if (start !== -1) walk.cursor = start + line.length;
  }
}

function hasOnlyBlankPictures(link: Tokens.Link) {
  const pictures = link.tokens.filter((token) => token.type === "image");
  return (
    pictures.length > 0 &&
    link.tokens.every((token) =>
      token.type === "image"
        ? !(token as Tokens.Image).text.trim()
        : !token.raw.trim(),
    )
  );
}

function altText(image: Tokens.Image): string {
  if (!image.tokens.some((token) => token.type === "image")) return image.text;
  return image.tokens
    .map((token) =>
      token.type === "image" ? altText(token as Tokens.Image) : token.raw,
    )
    .join("");
}

function referenceLabel(token: Tokens.Image | Tokens.Link) {
  if (token.raw.endsWith(")")) return null;
  const written = /\]\[([^\]]*)\]$/.exec(token.raw)?.[1];
  return normalizeLabel(written || token.text);
}

function normalizeLabel(label: string) {
  return label.trim().replace(/\s+/g, " ").toLowerCase();
}

// The lexer reads every line ending as `\n`; edits are mapped back so the
// original ones stay.
function normalizeLineEndings(input: string) {
  if (!input.includes("\r")) return { source: input, originalOffsets: null };

  let source = "";
  const originalOffsets: number[] = [];
  for (let index = 0; index < input.length; index++) {
    originalOffsets.push(index);
    if (input[index] === "\r") {
      source += "\n";
      if (input[index + 1] === "\n") index++;
    } else {
      source += input[index];
    }
  }
  originalOffsets.push(input.length);
  return { source, originalOffsets };
}

function applyEdits(
  input: string,
  edits: Edit[],
  originalOffsets: number[] | null,
) {
  const sorted = [...edits].sort((a, b) => a.start - b.start);
  let result = "";
  let position = 0;
  let lastDefinitionEnd = -1;

  for (const edit of sorted) {
    const start = originalOffsets ? originalOffsets[edit.start] : edit.start;
    const end = originalOffsets ? originalOffsets[edit.end] : edit.end;
    if (start < position) continue;

    result += input.slice(position, start) + edit.text;
    position = end;
    lastDefinitionEnd = edit.definition ? end : -1;
  }

  const rest = input.slice(position);
  if (lastDefinitionEnd === position && !rest.trim()) {
    return result.trimEnd();
  }
  return result + rest;
}
