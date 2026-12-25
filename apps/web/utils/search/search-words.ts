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
const DATE_ONLY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

function isSearchDate(value: string): boolean {
  const normalized = DATE_ONLY_PATTERN.test(value)
    ? `${value}T00:00:00.000Z`
    : value;
  return !Number.isNaN(new Date(normalized).getTime());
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
