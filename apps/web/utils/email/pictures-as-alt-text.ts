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
  // Some text was not read, so a definition might still be used there.
  partial?: boolean;
};

// Reading time grows with the length of the text and with how markup is nested.
const MAX_LENGTH = 250_000;
// A piece of text longer than this, or with too much markup, stays as written.
const MAX_CHUNK_LENGTH = 6000;
const MAX_CHUNK_WEIGHT = 400;
// A chunk is cut at the first line start after this many characters.
const CHUNK_TARGET = 1500;
// Reading a chunk costs about its length times its markup; chunks past this
// total in one text stay as written.
const MAX_TOTAL_COST = 4_000_000;
// How far past the end of the previous token the next one may start.
const MAX_GAP = 256;
const FENCE = /^ {0,3}(`{3,}|~{3,})/;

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
  try {
    const { chunks, partial } = lexChunks(source);
    for (const chunk of chunks) {
      walk.cursor = chunk.start;
      visitAll(chunk.tokens, walk);
    }
    walk.partial = partial;
  } catch (error) {
    // Nesting deeper than the stack allows: the text stays as written.
    if (error instanceof RangeError) return input;
    throw error;
  }
  if (!walk.edits.length) return input;

  for (const definition of walk.definitions) {
    const stillUsed = walk.keptReferences.has(definition.tag);
    if (
      !walk.partial &&
      walk.replacedImages.has(definition.tag) &&
      !stillUsed
    ) {
      walk.edits.push({ ...definition, text: "", definition: true });
    }
  }

  return applyEdits(input, walk.edits, originalOffsets);
}

function lexChunks(source: string) {
  const lexer = new Lexer();
  const chunks: { start: number; tokens: Token[] }[] = [];
  let totalCost = 0;
  let partial = false;

  for (const { start, end } of splitChunks(source)) {
    const text = source.slice(start, end);
    if (!text.includes("[")) continue;

    const cost = readingCost(text);
    if (cost === null || totalCost + cost > MAX_TOTAL_COST) {
      partial = true;
      continue;
    }
    totalCost += cost;
    const tokens: Token[] = [];
    lexer.blockTokens(text, tokens);
    chunks.push({ start, tokens });
  }

  // Inline reading comes last so a definition counts wherever it stands.
  for (const paragraph of lexer.inlineQueue) {
    const cost = readingCost(paragraph.src);
    if (cost === null || totalCost + cost > MAX_TOTAL_COST) {
      partial = true;
      continue;
    }
    totalCost += cost;
    lexer.inlineTokens(paragraph.src, paragraph.tokens);
  }
  return { chunks, partial };
}

// Cuts only where a line starts without indentation and outside a code fence,
// so what belongs together (an item and its continuation, code) stays together.
function splitChunks(source: string) {
  const chunks: { start: number; end: number }[] = [];
  let chunkStart = 0;
  let fence: string | null = null;
  let previousBlank = false;

  for (let lineStart = 0; lineStart < source.length; ) {
    let lineEnd = source.indexOf("\n", lineStart);
    if (lineEnd === -1) lineEnd = source.length;
    const line = source.slice(lineStart, lineEnd);
    const blank = !line.trim();

    if (fence) {
      const closing = FENCE.exec(line)?.[1];
      if (closing?.[0] === fence[0] && closing.length >= fence.length) {
        fence = null;
      }
    } else {
      const opening = FENCE.exec(line)?.[1];
      const canCut = !blank && !/^\s/.test(line) && lineStart > chunkStart;
      if (canCut && (previousBlank || lineStart - chunkStart >= CHUNK_TARGET)) {
        chunks.push({ start: chunkStart, end: lineStart });
        chunkStart = lineStart;
      }
      if (opening) fence = opening;
    }
    previousBlank = blank;
    lineStart = lineEnd + 1;
  }
  chunks.push({ start: chunkStart, end: source.length });
  return chunks;
}

function readingCost(text: string) {
  if (text.length > MAX_CHUNK_LENGTH) return null;
  let weight = 0;
  for (const character of text) {
    if ("[*_~>\n".includes(character)) weight++;
  }
  if (weight > MAX_CHUNK_WEIGHT) return null;
  return text.length * (1 + weight);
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
