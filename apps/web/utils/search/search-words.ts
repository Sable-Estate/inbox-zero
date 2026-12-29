export type SearchWordKey = "from" | "in" | "has" | "before" | "after";

export type SearchWord = {
  key: SearchWordKey;
  value: string;
};

export type ParsedSearchQuery = {
  text: string;
  words: SearchWord[];
};

const WORD_PATTERN = /^(from|in|has|before|after):(.+)$/i;
const FULL_DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const FULL_TIME_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})?$/;

/** A date is a full day or a full time; a bare year or year-month is not one. */
export function isFullSearchDate(value: string): boolean {
  const trimmed = value.trim();
  if (!FULL_DAY_PATTERN.test(trimmed) && !FULL_TIME_PATTERN.test(trimmed)) {
    return false;
  }
  const normalized = FULL_DAY_PATTERN.test(trimmed)
    ? `${trimmed}T00:00:00.000Z`
    : trimmed;
  return !Number.isNaN(new Date(normalized).getTime());
}

function isSearchDate(value: string): boolean {
  return isFullSearchDate(value);
}

/**
 * from:, in:, has:file, before: and after: are words; anything else — including
 * an unknown word before a colon — stays text.
 */
export function parseSearchQuery(raw: string): ParsedSearchQuery {
  const textTokens: string[] = [];
  const words: SearchWord[] = [];
  for (const token of raw.trim().split(/\s+/).filter(Boolean)) {
    const match = token.match(WORD_PATTERN);
    if (!match) {
      textTokens.push(token);
      continue;
    }
    const key = match[1].toLowerCase() as SearchWordKey;
    const value = match[2];
    if (key === "has" && value.toLowerCase() !== "file") {
      textTokens.push(token);
      continue;
    }
    if ((key === "before" || key === "after") && !isSearchDate(value)) {
      textTokens.push(token);
      continue;
    }
    words.push({ key, value });
  }
  return { text: textTokens.join(" "), words };
}

export function searchWordToken(word: SearchWord): string {
  return `${word.key}:${word.value}`;
}

export function buildSearchQueryText(
  text: string,
  words: SearchWord[],
): string {
  return [...words.map(searchWordToken), text].filter(Boolean).join(" ");
}

export function removeSearchWord(raw: string, index: number): string {
  const parsed = parseSearchQuery(raw);
  return buildSearchQueryText(
    parsed.text,
    parsed.words.filter((_, wordIndex) => wordIndex !== index),
  );
}

/** in: matches a mailbox name or address; has:file is filtered on the rows. */
export function hasServerCriteria(parsed: ParsedSearchQuery): boolean {
  return (
    Boolean(parsed.text) ||
    parsed.words.some(
      (word) =>
        word.key === "from" || word.key === "before" || word.key === "after",
    )
  );
}
