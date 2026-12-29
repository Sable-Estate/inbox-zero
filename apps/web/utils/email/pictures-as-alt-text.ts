type Edit = { start: number; end: number; text: string; definition?: boolean };

type Scan = {
  source: string;
  // 1 where text is code or a definition line: nothing in it is read.
  mask: Uint8Array;
  // For `[`: the index of its `]`. For `(`: the index of its `)` when no
  // whitespace lies between them.
  pair: Int32Array;
  // For `(` followed by whitespace with every inner `(` closed: that whitespace.
  spaceEnd: Int32Array;
  // 1 for a `[` with no bracket inside it.
  leaf: Uint8Array;
  definitions: { start: number; end: number; label: string }[];
  defined: Set<string>;
  replacedLabels: Set<string>;
  usedLabels: Set<string>;
  replacedCount: number;
  nextStops: Map<string, Int32Array>;
};

const MAX_ALT_LENGTH = 1000;
const MAX_LABEL_LENGTH = 999;
const MAX_ADDRESS_LENGTH = 200_000;
// Alt text and link text nest; deeper than this stays as written.
const MAX_DEPTH = 40;

const TAB = 9;
const LF = 10;
const CR = 13;
const SPACE = 32;
const BANG = 33;
const DOUBLE_QUOTE = 34;
const SINGLE_QUOTE = 39;
const OPEN_PAREN = 40;
const CLOSE_PAREN = 41;
const LESS_THAN = 60;
const GREATER_THAN = 62;
const OPEN_BRACKET = 91;
const BACKSLASH = 92;
const CLOSE_BRACKET = 93;
const BACKTICK = 96;
const TILDE = 126;

/**
 * Shows each markdown picture, `![alt](address)` and `![alt][name]`, as its
 * alt text. For text that is escaped afterwards, so nothing else in it loads.
 * Code and everything else around the pictures stays letter for letter.
 */
export function picturesAsAltText(input: string): string {
  if (!input.includes("![")) return input;

  const scan = readStructure(input);
  const edits = findEdits(scan, 0, input.length, 0);

  for (const definition of scan.definitions) {
    if (
      scan.replacedLabels.has(definition.label) &&
      !scan.usedLabels.has(definition.label)
    ) {
      edits.push({ ...definition, text: "", definition: true });
    }
  }
  if (!edits.length) return input;

  edits.sort((a, b) => a.start - b.start);
  return render(input, 0, input.length, edits, true);
}

// One pass over the lines: finds code and definitions, and pairs every
// bracket and parenthesis, so no later step has to search for a closing one.
function readStructure(source: string): Scan {
  const length = source.length;
  const scan: Scan = {
    source,
    mask: new Uint8Array(length),
    pair: new Int32Array(length).fill(-1),
    spaceEnd: new Int32Array(length).fill(-1),
    leaf: new Uint8Array(length),
    definitions: [],
    defined: new Set(),
    replacedLabels: new Set(),
    usedLabels: new Set(),
    replacedCount: 0,
    nextStops: new Map(),
  };

  const brackets: number[] = [];
  let fence: Fence | null = null;
  // Whether the line before is a line of a paragraph, which a definition
  // can't follow directly.
  let paragraph = false;
  let previousQuotes = 0;
  let inList = false;
  // The column where the text of the last list item starts.
  let itemColumn = 0;
  let nextBacktick = -2;

  for (let lineStart = 0; lineStart < length; ) {
    let lineEnd = lineStart;
    while (lineEnd < length) {
      const code = source.charCodeAt(lineEnd);
      if (code === LF || code === CR) break;
      lineEnd++;
    }
    const nextLine =
      source.charCodeAt(lineEnd) === CR && source.charCodeAt(lineEnd + 1) === LF
        ? lineEnd + 2
        : lineEnd + 1;

    if (fence && endsWithQuote(source, lineStart, lineEnd, fence)) {
      fence = null;
    }
    if (fence) {
      paragraph = false;
      scan.mask.fill(1, lineStart, lineEnd);
      if (closesFence(source, lineStart, lineEnd, fence)) fence = null;
      lineStart = nextLine;
      continue;
    }

    if (isBlank(source, lineStart, lineEnd)) {
      brackets.length = 0;
      paragraph = false;
      previousQuotes = 0;
      lineStart = nextLine;
      continue;
    }

    const containers = readContainers(source, lineStart, lineEnd);
    const content = containers.at;
    const opening = readFenceStart(source, content, lineEnd, containers);
    if (opening) {
      fence = opening;
      paragraph = false;
      brackets.length = 0;
      scan.mask.fill(1, lineStart, lineEnd);
      lineStart = nextLine;
      continue;
    }

    const blankInContainers = isBlank(source, content, lineEnd);
    const startsBlock =
      !paragraph || containers.quotes > previousQuotes || containers.lists > 0;
    previousQuotes = containers.quotes;
    const definition = startsBlock
      ? readDefinition(source, content, lineEnd)
      : null;
    if (definition) {
      paragraph = false;
      brackets.length = 0;
      scan.mask.fill(1, lineStart, lineEnd);
      scan.defined.add(definition.label);
      scan.definitions.push({
        start: content,
        end: lineEnd,
        label: definition.label,
      });
      lineStart = nextLine;
      continue;
    }

    const indent = indentWidth(source, content);
    if (containers.lists > 0) {
      inList = true;
      itemColumn = content - containers.quoteEnd;
    } else if (indent === 0) inList = false;
    // Inside a list item an indented line continues the item, and is code only
    // four or more columns past the item's own text.
    const indentedCode: boolean =
      !paragraph && indent >= (inList ? itemColumn + 4 : 4);
    paragraph =
      !blankInContainers &&
      !indentedCode &&
      !isHeadingOrRule(source, content, lineEnd);
    if (nextBacktick !== -1 && nextBacktick < lineStart) {
      nextBacktick = source.indexOf("`", lineStart);
    }
    if (nextBacktick !== -1 && nextBacktick < lineEnd) {
      maskCodeSpans(scan, nextBacktick, lineStart, lineEnd);
    }
    pairLine(scan, lineStart, lineEnd, brackets);
    lineStart = nextLine;
  }
  return scan;
}

function indentWidth(source: string, from: number) {
  let width = 0;
  for (let at = from; at < source.length; at++) {
    const code = source.charCodeAt(at);
    if (code === SPACE) width++;
    else if (code === TAB) width += 4 - (width % 4);
    else break;
  }
  return width;
}

function pairLine(scan: Scan, start: number, end: number, brackets: number[]) {
  const { source, mask, pair, leaf } = scan;
  const parens: number[] = [];

  for (let at = start; at < end; at++) {
    if (mask[at]) continue;
    const code = source.charCodeAt(at);

    if (code === BACKSLASH) {
      at++;
    } else if (code === OPEN_BRACKET) {
      if (brackets.length) leaf[brackets[brackets.length - 1]] = 0;
      leaf[at] = 1;
      brackets.push(at);
    } else if (code === CLOSE_BRACKET) {
      const open = brackets.pop();
      if (open !== undefined) pair[open] = at;
    } else if (code === OPEN_PAREN) {
      parens.push(at);
    } else if (code === CLOSE_PAREN) {
      const open = parens.pop();
      if (open !== undefined) pair[open] = at;
    } else if (code === SPACE || code === TAB) {
      endRun(scan, parens, at);
    }
  }
  endRun(scan, parens, end);
}

// A parenthesis still open where whitespace comes can only start an address
// with a title, and only if no other parenthesis is open inside it.
function endRun(scan: Scan, parens: number[], at: number) {
  const open = parens.pop();
  if (open !== undefined) scan.spaceEnd[open] = at;
  parens.length = 0;
}

function maskCodeSpans(
  scan: Scan,
  first: number,
  lineStart: number,
  end: number,
) {
  const { source } = scan;
  const positions: number[] = [];
  const lengths: number[] = [];

  for (let at = first; at < end; ) {
    if (source.charCodeAt(at) !== BACKTICK) {
      at++;
      continue;
    }
    let runEnd = at;
    while (runEnd < end && source.charCodeAt(runEnd) === BACKTICK) runEnd++;
    positions.push(at);
    lengths.push(runEnd - at);
    at = runEnd;
  }

  const nextSame: number[] = new Array(positions.length);
  const lastByLength = new Map<number, number>();
  for (let index = positions.length - 1; index >= 0; index--) {
    nextSame[index] = lastByLength.get(lengths[index]) ?? -1;
    lastByLength.set(lengths[index], index);
  }

  for (let index = 0; index < positions.length; ) {
    const closing = nextSame[index];
    if (closing === -1 || isEscaped(source, positions[index], lineStart)) {
      index++;
      continue;
    }
    scan.mask.fill(1, positions[index], positions[closing] + lengths[closing]);
    index = closing + 1;
  }
}

function isEscaped(source: string, at: number, lowest: number) {
  let backslashes = 0;
  while (
    at - backslashes > lowest &&
    source.charCodeAt(at - backslashes - 1) === BACKSLASH
  ) {
    backslashes++;
  }
  return backslashes % 2 === 1;
}

function isBlank(source: string, start: number, end: number) {
  for (let at = start; at < end; at++) {
    const code = source.charCodeAt(at);
    if (code !== SPACE && code !== TAB) return false;
  }
  return true;
}

type Fence = {
  character: number;
  length: number;
  quotes: number;
  lists: number;
};

// Skips what a quote or a list puts before the text of a line.
function readContainers(source: string, start: number, end: number) {
  let at = start;
  let marked = false;
  let quotes = 0;
  let lists = 0;
  let quoteEnd = start;

  for (;;) {
    let next = at;
    while (next < end && source.charCodeAt(next) === SPACE) next++;
    const code = source.charCodeAt(next);
    if (next >= end || (!marked && next - at > 3)) {
      return { at, quotes, lists, quoteEnd };
    }

    if (code === GREATER_THAN) {
      quotes++;
      next++;
      if (source.charCodeAt(next) === SPACE) next++;
      if (lists === 0) quoteEnd = next;
    } else if (
      (code === 45 || code === 42 || code === 43) &&
      isSeparator(source, next + 1, end)
    ) {
      lists++;
      next++;
      while (next < end && next - at <= 4 && source.charCodeAt(next) === SPACE)
        next++;
    } else {
      const digitsEnd = skipDigits(source, next, end);
      const mark = source.charCodeAt(digitsEnd);
      if (
        digitsEnd > next &&
        digitsEnd - next <= 9 &&
        (mark === 46 || mark === CLOSE_PAREN) &&
        isSeparator(source, digitsEnd + 1, end)
      ) {
        lists++;
        next = digitsEnd + 1;
        while (next < end && source.charCodeAt(next) === SPACE) next++;
      } else {
        return {
          at: marked ? at : Math.min(at + 3, next),
          quotes,
          lists,
          quoteEnd,
        };
      }
    }
    marked = true;
    at = next;
  }
}

function skipDigits(source: string, start: number, end: number) {
  let at = start;
  while (at < end) {
    const code = source.charCodeAt(at);
    if (code < 48 || code > 57) break;
    at++;
  }
  return at;
}

function isSeparator(source: string, at: number, end: number) {
  if (at >= end) return true;
  const code = source.charCodeAt(at);
  return code === SPACE || code === TAB;
}

function readFenceStart(
  source: string,
  content: number,
  end: number,
  containers: { quotes: number; lists: number },
): Fence | null {
  let at = content;
  while (at < end && at - content < 4 && source.charCodeAt(at) === SPACE) at++;
  if (at - content > 3) return null;

  const character = source.charCodeAt(at);
  if (character !== BACKTICK && character !== TILDE) return null;
  let runEnd = at;
  while (runEnd < end && source.charCodeAt(runEnd) === character) runEnd++;
  if (runEnd - at < 3) return null;

  if (character === BACKTICK) {
    for (let index = runEnd; index < end; index++) {
      if (source.charCodeAt(index) === BACKTICK) return null;
    }
  }
  return {
    character,
    length: runEnd - at,
    quotes: containers.quotes,
    lists: containers.lists,
  };
}

// A fence in a quote ends with the quote.
function endsWithQuote(
  source: string,
  start: number,
  end: number,
  fence: Fence,
) {
  return (
    fence.quotes > 0 && readContainers(source, start, end).quotes < fence.quotes
  );
}

// The closing line has the quotes of the opening one and no new list mark;
// inside a list it may be indented as far as the item is.
function closesFence(source: string, start: number, end: number, fence: Fence) {
  const containers = readContainers(source, start, end);
  if (containers.quotes !== fence.quotes) return false;
  if (containers.lists > 0 && fence.lists === 0) return false;
  if (containers.lists > 0 && containers.lists !== fence.lists) return false;

  let at = containers.at;
  const first = at;
  while (at < end && source.charCodeAt(at) === SPACE) at++;
  if (at - first > 3 && fence.lists === 0) return false;

  const runStart = at;
  while (at < end && source.charCodeAt(at) === fence.character) at++;
  return at - runStart >= fence.length && isBlank(source, at, end);
}

// `[name]: address` with an optional title, on one line.
function readDefinition(source: string, content: number, end: number) {
  let at = content;
  while (at < end && at - content < 4 && source.charCodeAt(at) === SPACE) at++;
  if (at - content > 3 || source.charCodeAt(at) !== OPEN_BRACKET) return null;

  const labelStart = at + 1;
  let close = labelStart;
  while (close < end && close - labelStart <= MAX_LABEL_LENGTH) {
    const code = source.charCodeAt(close);
    if (code === CLOSE_BRACKET) break;
    if (code === OPEN_BRACKET) return null;
    close += code === BACKSLASH ? 2 : 1;
  }
  if (close >= end || source.charCodeAt(close) !== CLOSE_BRACKET) return null;
  if (source.charCodeAt(close + 1) !== 58) return null;

  const label = normalizeLabel(source.slice(labelStart, close));
  if (!label) return null;

  at = close + 2;
  while (at < end && isHorizontalSpace(source.charCodeAt(at))) at++;
  const addressStart = at;
  if (source.charCodeAt(at) === LESS_THAN) {
    while (at < end && source.charCodeAt(at) !== GREATER_THAN) at++;
    if (at >= end) return null;
    at++;
  } else {
    while (at < end && !isHorizontalSpace(source.charCodeAt(at))) at++;
  }
  if (at === addressStart) return null;

  const restStart = at;
  while (at < end && isHorizontalSpace(source.charCodeAt(at))) at++;
  if (at < end) {
    if (at === restStart) return null;
    const opening = source.charCodeAt(at);
    const closing = opening === OPEN_PAREN ? CLOSE_PAREN : opening;
    if (
      opening !== DOUBLE_QUOTE &&
      opening !== SINGLE_QUOTE &&
      opening !== OPEN_PAREN
    ) {
      return null;
    }
    let close = at + 1;
    while (close < end && source.charCodeAt(close) !== closing) {
      close += source.charCodeAt(close) === BACKSLASH ? 2 : 1;
    }
    if (close >= end || !isBlank(source, close + 1, end)) return null;
  }
  return { label };
}

function isHeadingOrRule(source: string, content: number, end: number) {
  let at = content;
  while (at < end && at - content < 3 && source.charCodeAt(at) === SPACE) at++;
  const code = source.charCodeAt(at);

  if (code === 35) {
    let hashes = at;
    while (hashes < end && source.charCodeAt(hashes) === 35) hashes++;
    return hashes - at <= 6 && isSeparator(source, hashes, end);
  }
  if (code !== 45 && code !== 42 && code !== 95 && code !== 61) return false;
  let marks = 0;
  for (; at < end; at++) {
    const current = source.charCodeAt(at);
    if (current === code) marks++;
    else if (!isHorizontalSpace(current)) return false;
  }
  return marks >= 3 || (code === 61 && marks >= 1);
}

function isHorizontalSpace(code: number) {
  return code === SPACE || code === TAB;
}

function normalizeLabel(label: string) {
  return label.trim().replace(/\s+/g, " ").toLowerCase();
}

function findEdits(
  scan: Scan,
  from: number,
  to: number,
  depth: number,
): Edit[] {
  const { source, mask } = scan;
  const edits: Edit[] = [];

  for (let at = from; at < to; ) {
    if (mask[at]) {
      at++;
      continue;
    }
    const code = source.charCodeAt(at);

    if (code === BACKSLASH) {
      at += 2;
      continue;
    }

    if (code === BANG && source.charCodeAt(at + 1) === OPEN_BRACKET) {
      const picture = readPicture(scan, at, to);
      if (picture) {
        const alt = altText(scan, picture.altStart, picture.altEnd, depth);
        edits.push({ start: at, end: picture.end, text: alt });
        scan.replacedCount++;
        if (picture.label) scan.replacedLabels.add(picture.label);
        at = picture.end;
        continue;
      }
      at++;
      continue;
    }

    if (code === OPEN_BRACKET) {
      const link = readLink(scan, at, to);
      if (link) {
        const outcome = readLinkText(scan, at, link, depth, edits);
        if (link.label && outcome !== "dropped") {
          scan.usedLabels.add(link.label);
        }
        if (outcome !== "skipped") {
          at = link.end;
          continue;
        }
      }
    }
    at++;
  }
  return edits;
}

function altText(scan: Scan, start: number, end: number, depth: number) {
  if (depth >= MAX_DEPTH) return flatAltText(scan, start, end);
  const edits = findEdits(scan, start, end, depth + 1);
  return render(scan.source, start, end, edits, false);
}

// Past the depth limit: every picture inside shows as its own alt text, read
// one picture after the other.
function flatAltText(scan: Scan, start: number, end: number) {
  const { source, mask } = scan;
  const open: { close: number; end: number }[] = [];
  let result = "";
  let from = start;

  for (let at = start; at < end; ) {
    const top = open[open.length - 1];
    if (top && at === top.close) {
      result += source.slice(from, at);
      at = top.end;
      from = at;
      open.pop();
      continue;
    }
    if (mask[at]) {
      at++;
      continue;
    }
    const code = source.charCodeAt(at);
    if (code === BACKSLASH) {
      at += 2;
      continue;
    }
    if (code === BANG && source.charCodeAt(at + 1) === OPEN_BRACKET) {
      const picture = readPicture(scan, at, top ? top.close : end);
      if (picture && picture.end <= (top ? top.end : end)) {
        result += source.slice(from, at);
        open.push({ close: picture.altEnd, end: picture.end });
        at = picture.altStart;
        from = at;
        continue;
      }
    }
    at++;
  }
  return result + source.slice(from, end);
}

// A link around pictures keeps its address; one left with no text is dropped.
function readLinkText(
  scan: Scan,
  open: number,
  link: { close: number; end: number; label: string | null },
  depth: number,
  edits: Edit[],
) {
  if (depth >= MAX_DEPTH) return "skipped";

  const before = scan.replacedCount;
  const inner = findEdits(scan, open + 1, link.close, depth + 1);
  if (scan.replacedCount === before) return "kept";

  const text = render(scan.source, open + 1, link.close, inner, false);
  if (text.trim() === "") {
    edits.push({ start: open, end: link.end, text: "" });
    return "dropped";
  }
  edits.push({ start: open + 1, end: link.close, text });
  return "kept";
}

function readPicture(scan: Scan, bang: number, to: number) {
  const open = bang + 1;
  const close = scan.pair[open];
  if (close < 0 || close >= to || close - open - 1 > MAX_ALT_LENGTH) {
    return null;
  }

  const target = readTarget(scan, open, close, to);
  if (!target) return null;
  return {
    altStart: open + 1,
    altEnd: close,
    end: target.end,
    label: target.label,
  };
}

function readLink(scan: Scan, open: number, to: number) {
  const close = scan.pair[open];
  if (close < 0 || close >= to) return null;

  const target = readTarget(scan, open, close, to);
  if (!target) return null;
  return { close, end: target.end, label: target.label };
}

// What follows `]`: an address, a name in brackets, or the text itself as a
// name. `label` is set when the target is a definition.
function readTarget(scan: Scan, open: number, close: number, to: number) {
  const { source } = scan;
  const next = source.charCodeAt(close + 1);

  if (next === OPEN_PAREN && close + 1 < to) {
    const end = readAddressEnd(scan, close + 1, to);
    return end === -1 ? null : { end, label: null };
  }
  if (scan.defined.size === 0) return null;

  if (next === OPEN_BRACKET && close + 1 < to) {
    const nameClose = scan.pair[close + 1];
    if (nameClose < 0 || nameClose >= to) return null;
    const written = source.slice(close + 2, nameClose);
    if (written === "") return definedLabel(scan, open, close);
    if (!scan.leaf[close + 1] || written.length > MAX_LABEL_LENGTH) return null;
    const label = normalizeLabel(written);
    return scan.defined.has(label) ? { end: nameClose + 1, label } : null;
  }
  return definedLabel(scan, open, close);
}

function definedLabel(scan: Scan, open: number, close: number) {
  if (!scan.leaf[open] || close - open - 1 > MAX_LABEL_LENGTH) return null;
  const label = normalizeLabel(scan.source.slice(open + 1, close));
  if (!scan.defined.has(label)) return null;

  const next = scan.source.charCodeAt(close + 1);
  const end =
    next === OPEN_BRACKET && scan.source.charCodeAt(close + 2) === CLOSE_BRACKET
      ? close + 3
      : close + 1;
  return { end, label };
}

// Index after the `)` of `(address)` or `(address "title")`, or -1.
function readAddressEnd(scan: Scan, open: number, to: number) {
  const { source } = scan;
  let at: number;

  if (source.charCodeAt(open + 1) === LESS_THAN) {
    const stop = nextStop(scan, "angle", open + 2);
    if (
      stop >= to ||
      source.charCodeAt(stop) !== GREATER_THAN ||
      stop - open - 2 > MAX_ADDRESS_LENGTH
    ) {
      return -1;
    }
    at = stop + 1;
  } else {
    const close = scan.pair[open];
    if (close >= 0) {
      const addressLength = close - open - 1;
      return close < to && addressLength <= MAX_ADDRESS_LENGTH ? close + 1 : -1;
    }
    const space = scan.spaceEnd[open];
    if (space < 0 || space >= to || space - open - 1 > MAX_ADDRESS_LENGTH) {
      return -1;
    }
    at = space;
  }

  while (at < to && isHorizontalSpace(source.charCodeAt(at))) at++;
  const code = source.charCodeAt(at);
  if (code === DOUBLE_QUOTE || code === SINGLE_QUOTE) {
    const stop = nextStop(
      scan,
      code === DOUBLE_QUOTE ? "double" : "single",
      at + 1,
    );
    if (stop >= to || source.charCodeAt(stop) !== code) return -1;
    at = stop + 1;
    while (at < to && isHorizontalSpace(source.charCodeAt(at))) at++;
  }
  return at < to && source.charCodeAt(at) === CLOSE_PAREN ? at + 1 : -1;
}

// The first place at or after `from` where a search for the closing character
// of `kind` ends: the character itself or a line end. Computed once per text.
function nextStop(
  scan: Scan,
  kind: "angle" | "double" | "single",
  from: number,
) {
  let stops = scan.nextStops.get(kind);
  if (!stops) {
    stops = computeStops(scan.source, kind);
    scan.nextStops.set(kind, stops);
  }
  return from < stops.length ? stops[from] : scan.source.length;
}

function computeStops(source: string, kind: "angle" | "double" | "single") {
  const length = source.length;
  const stops = new Int32Array(length);
  let filled = 0;
  let backslashes = 0;

  for (let at = 0; at < length; at++) {
    const code = source.charCodeAt(at);
    const escaped = backslashes % 2 === 1;
    backslashes = code === BACKSLASH ? backslashes + 1 : 0;

    let stop: boolean;
    if (code === LF || code === CR) stop = true;
    else if (kind === "angle")
      stop = code === GREATER_THAN || code === LESS_THAN;
    else if (escaped) stop = false;
    else stop = code === (kind === "double" ? DOUBLE_QUOTE : SINGLE_QUOTE);

    if (stop) {
      stops.fill(at, filled, at + 1);
      filled = at + 1;
    }
  }
  stops.fill(length, filled, length);
  return stops;
}

function render(
  source: string,
  from: number,
  to: number,
  edits: Edit[],
  trimAfterDefinition: boolean,
) {
  let result = "";
  let position = from;
  let lastDefinitionEnd = -1;

  for (const edit of edits) {
    if (edit.start < position) continue;
    result += source.slice(position, edit.start) + edit.text;
    position = edit.end;
    lastDefinitionEnd = edit.definition ? edit.end : -1;
  }

  const rest = source.slice(position, to);
  if (trimAfterDefinition && lastDefinitionEnd === position && !rest.trim()) {
    // The line breaks that led to the definition go, the blanks that end the
    // line before stay.
    const text = result.trimEnd();
    return text + /^[ \t]*/.exec(result.slice(text.length))?.[0];
  }
  return result + rest;
}
