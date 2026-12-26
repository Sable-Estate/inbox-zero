export const assistantAllowedTags = {
  emails: [],
  email: ["id", "threadid", "index"],
  "email-detail": ["id", "threadid"],
  "rule-suggestions": [],
  "rule-suggestion": [
    "name",
    "when",
    "do",
    "label",
    "archive",
    "notify",
    "draft",
    "markread",
  ],
};

const tagNamesPattern = Object.keys(assistantAllowedTags).join("|");
const quotedValuePattern = `(?:"[^"]*"|'[^']*'|[“”][^“”]*[“”]|[‘’][^‘’]*[‘’])`;
const entityTagStartPattern = new RegExp(
  `&lt;/?(?:${tagNamesPattern})(?=[\\s/]|&gt;)`,
  "gi",
);
const backslashEscapedTagPattern = new RegExp(
  `\\\\(</?(?:${tagNamesPattern})(?=[\\s/>]))`,
  "gi",
);
const tagStartPattern = new RegExp(
  `</?(?:${tagNamesPattern})(?=[\\s/>])`,
  "giy",
);
const openingTagStartPattern = new RegExp(
  `<(?:${tagNamesPattern})(?=[\\s/>])`,
  "giy",
);
const emailCardStartPattern = /^<email(?:-detail)?(?=[\s>])/i;
const tagAttributePattern =
  /([^\s=<>"']+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g;
const smartDoubleQuotedAttributePattern = /=\s*[“”]([^“”]*)[“”]/g;
const smartSingleQuotedAttributePattern = /=\s*[‘’]([^‘’]*)[‘’]/g;
const tagWhitespacePattern = /("[^"]*"|'[^']*')|\s+/g;
const encodedDoubleQuotes = ["&quot;", "&#34;", "&#x22;"];
const encodedSingleQuotes = ["&apos;", "&#39;", "&#x27;"];
type QuoteKind =
  | "ascii-double"
  | "ascii-single"
  | "smart-double"
  | "smart-single"
  | "encoded-double"
  | "encoded-single";

export function normalizeAssistantTagMarkup(content: string) {
  const unescaped = decodeEntityEscapedTags(content).replace(
    backslashEscapedTagPattern,
    "$1",
  );
  const normalized = replaceTags(
    unescaped,
    findTags(unescaped, tagStartPattern),
    (tag) => normalizeTag(unescaped.slice(tag.start, tag.end)),
  );
  return expandSelfClosingTags(normalized);
}

/** Drops every tag the chat would render as a card, in any form it accepts. */
export function stripAssistantTags(content: string) {
  const normalized = normalizeAssistantTagMarkup(content);
  return replaceTags(
    normalized,
    findTags(normalized, tagStartPattern),
    () => "",
  );
}

/** The thread id each email card in a reply names, null for a card without one. */
export function findEmailCardThreadIds(content: string): (string | null)[] {
  const normalized = normalizeAssistantTagMarkup(content);
  return findTags(normalized, tagStartPattern)
    .map((tag) => normalized.slice(tag.start, tag.end))
    .filter((tag) => emailCardStartPattern.test(tag))
    .map(
      (tag) => getTagAttribute(tag, "threadid") || getTagAttribute(tag, "id"),
    );
}

type TagSpan = { start: number; bodyStart: number; end: number };

/**
 * Finds the tags that start with `startPattern` and end at the first `>` that
 * is not inside a quoted value. A tag with no such `>` is not a tag, and the
 * search moves on from the character after its `<`.
 */
function findTags(
  content: string,
  startPattern: RegExp,
  accept: (tag: TagSpan) => boolean = () => true,
): TagSpan[] {
  const tags: TagSpan[] = [];
  let scanner: ReturnType<typeof createTagEndScanner> | undefined;
  let from = 0;

  while (true) {
    const start = content.indexOf("<", from);
    if (start === -1) break;

    startPattern.lastIndex = start;
    const startMatch = startPattern.exec(content);
    if (startMatch) {
      scanner ??= createTagEndScanner(content);
      const bodyStart = start + startMatch[0].length;
      const closing = scanner(bodyStart);
      if (closing !== -1) {
        const tag = { start, bodyStart, end: closing + 1 };
        if (accept(tag)) {
          tags.push(tag);
          from = tag.end;
          continue;
        }
      }
    }
    from = start + 1;
  }

  return tags;
}

function replaceTags(
  content: string,
  tags: TagSpan[],
  replacement: (tag: TagSpan) => string,
) {
  if (!tags.length) return content;

  let result = "";
  let copyFrom = 0;
  for (const tag of tags) {
    result += content.slice(copyFrom, tag.start) + replacement(tag);
    copyFrom = tag.end;
  }
  return result + content.slice(copyFrom);
}

function expandSelfClosingTags(content: string) {
  const tags = findTags(
    content,
    openingTagStartPattern,
    (tag) => tag.end - 2 >= tag.bodyStart && content[tag.end - 2] === "/",
  );

  return replaceTags(content, tags, (tag) => {
    const name = content.slice(tag.start + 1, tag.bodyStart);
    let bodyEnd = tag.end - 2;
    while (bodyEnd > tag.bodyStart && /\s/.test(content[bodyEnd - 1])) {
      bodyEnd -= 1;
    }
    return `<${name}${content.slice(tag.bodyStart, bodyEnd)}></${name}>`;
  });
}

/**
 * Returns a function that finds, from a position just after a tag name, the
 * index of the `>` that closes the tag, or -1. Each position is worked out
 * once, so texts with many unterminated tags or quotes stay linear.
 */
function createTagEndScanner(content: string) {
  const length = content.length;
  const nextEnd = new Int32Array(length + 2).fill(-1);
  const nextDouble = new Int32Array(length + 2).fill(-1);
  const nextSingle = new Int32Array(length + 2).fill(-1);
  const nextSmartDouble = new Int32Array(length + 2).fill(-1);
  const nextSmartSingle = new Int32Array(length + 2).fill(-1);
  const allIndexes = [
    nextEnd,
    nextDouble,
    nextSingle,
    nextSmartDouble,
    nextSmartSingle,
  ];
  const nextByQuote: Record<number, Int32Array> = {
    34: nextDouble,
    39: nextSingle,
    8220: nextSmartDouble,
    8221: nextSmartDouble,
    8216: nextSmartSingle,
    8217: nextSmartSingle,
  };

  for (let index = length - 1; index >= 0; index--) {
    const code = content.charCodeAt(index);
    const quoteIndexes = nextByQuote[code];
    for (const indexes of allIndexes) indexes[index] = indexes[index + 1];
    if (quoteIndexes) quoteIndexes[index] = index;
    if (quoteIndexes || code === 62) nextEnd[index] = index;
  }

  // 0: not worked out yet, -1: no closing `>`, otherwise the closing index + 1.
  const outcomes = new Int32Array(length + 2);

  return (bodyStart: number) => {
    const visited: number[] = [];
    let outcome = -1;
    let position = bodyStart;

    while (true) {
      const known = outcomes[position];
      if (known !== 0) {
        outcome = known;
        break;
      }
      visited.push(position);

      const stop = nextEnd[position];
      if (stop === -1) break;
      if (content.charCodeAt(stop) === 62) {
        outcome = stop + 1;
        break;
      }

      const quoteEnd = nextByQuote[content.charCodeAt(stop)][stop + 1];
      if (quoteEnd === -1) break;
      position = quoteEnd + 1;
    }

    for (const visitedPosition of visited) outcomes[visitedPosition] = outcome;
    return outcome === -1 ? -1 : outcome - 1;
  };
}

function decodeEntityEscapedTags(content: string) {
  let normalized = "";
  let copyFrom = 0;

  for (const match of content.matchAll(entityTagStartPattern)) {
    const start = match.index;
    if (start < copyFrom) continue;

    const closingStart = findEntityTagClosing(content, start + match[0].length);
    if (closingStart === undefined) break;

    normalized += content.slice(copyFrom, start);
    normalized += decodeTagEntities(
      `<${content.slice(start + "&lt;".length, closingStart)}>`,
    );
    copyFrom = closingStart + "&gt;".length;
  }

  if (copyFrom === 0) return content;

  return normalized + content.slice(copyFrom);
}

function findEntityTagClosing(content: string, start: number) {
  let quote: QuoteKind | undefined;
  let cursor = start;

  while (cursor < content.length) {
    const quoteToken = getQuoteToken(content, cursor);
    if (quoteToken) {
      quote =
        quote === quoteToken.kind ? undefined : (quote ?? quoteToken.kind);
      cursor += quoteToken.length;
      continue;
    }

    if (
      !quote &&
      content[cursor] === "&" &&
      startsWithIgnoreCase(content, cursor, "&gt;")
    ) {
      return cursor;
    }

    cursor += 1;
  }
}

function getQuoteToken(content: string, cursor: number) {
  const character = content[cursor];
  if (character === '"') {
    return { kind: "ascii-double" as const, length: 1 };
  }
  if (character === "'") {
    return { kind: "ascii-single" as const, length: 1 };
  }
  if (character === "“" || character === "”") {
    return { kind: "smart-double" as const, length: 1 };
  }
  if (character === "‘" || character === "’") {
    return { kind: "smart-single" as const, length: 1 };
  }

  if (character !== "&") return;

  const doubleQuote = encodedDoubleQuotes.find((value) =>
    startsWithIgnoreCase(content, cursor, value),
  );
  if (doubleQuote) {
    return { kind: "encoded-double" as const, length: doubleQuote.length };
  }

  const singleQuote = encodedSingleQuotes.find((value) =>
    startsWithIgnoreCase(content, cursor, value),
  );
  if (singleQuote) {
    return { kind: "encoded-single" as const, length: singleQuote.length };
  }
}

function normalizeTag(tag: string) {
  return tag
    .replace(smartDoubleQuotedAttributePattern, '="$1"')
    .replace(smartSingleQuotedAttributePattern, "='$1'")
    .replace(
      tagWhitespacePattern,
      (_match, quotedAttribute: string | undefined) => quotedAttribute ?? " ",
    );
}

function decodeTagEntities(tag: string) {
  return tag
    .replace(/&(?:quot|#34|#x22);/gi, '"')
    .replace(/&(?:apos|#39|#x27);/gi, "'")
    .replace(/&amp;/gi, "&");
}

function startsWithIgnoreCase(content: string, cursor: number, value: string) {
  return (
    content.slice(cursor, cursor + value.length).toLowerCase() ===
    value.toLowerCase()
  );
}

function getTagAttribute(tag: string, name: string) {
  for (const [, key, double, single, bare] of tag.matchAll(
    tagAttributePattern,
  )) {
    if (key.toLowerCase() === name) return double ?? single ?? bare ?? null;
  }
  return null;
}
