const ALWAYS_INVISIBLE =
  /\u034F|\u17B4|\u17B5|\u180F|[\u00AD\u115F\u1160\u180E\u200B\u202A-\u202E\u2060-\u2065\u2066-\u206F\u3164\uFEFF\uFFA0\uFFF9-\uFFFB\u{1D173}-\u{1D17A}\u{E0000}-\u{E00FF}\u{E01F0}-\u{E0FFF}]/gu;
// Cheap test that lets plain text skip the replacements below.
const MAY_NEED_CLEANING =
  /[\u00AD\u061C\u115F\u1160\u200B-\u200F\u202A-\u202E\u2060-\u206F\u3164\uFEFF\uFFA0\uFFF9-\uFFFB\uD834\uDB40-\uDB43]|\u034F|\u17B4|\u17B5|[\u180B-\u180F]|[\uFE00-\uFE0F]/;
const WORD_CHARACTER = /^[\p{L}\p{N}]$/u;
const WRITTEN_WITHOUT_SPACES =
  /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}\p{Script=Tibetan}]$/u;
const CLOSING_MARK = /^[.,;:!?)\]}…"'”’»]$/u;
const OPENING_MARK = /^[([{"'“‘«]$/u;
const SELECTOR_OR_MARK_RUN = /[\uFE0E\uFE0F]{2,}|[\u200E\u200F\u061C]{3,}/g;
const VARIATION_SELECTOR_RUN =
  /[\u180B-\u180D\uFE00-\uFE0D\u{E0100}-\u{E01EF}]+/gu;
const JOINER_RUN = /[\u200C\u200D]+/g;
const CARRIES_VARIATION =
  /^[\p{Script=Han}\p{Script=Mongolian}\p{Extended_Pictographic}]$/u;
const EMOJI_BEFORE_JOINER =
  /^(?:[\p{Extended_Pictographic}\p{Emoji_Modifier}]|\uFE0F)$/u;
const EMOJI_AFTER_JOINER = /^\p{Extended_Pictographic}$/u;
const SCRIPT_USING_JOINERS =
  /^[\p{Script=Arabic}\p{Script=Syriac}\p{Script=Thaana}\p{Script=Devanagari}\p{Script=Bengali}\p{Script=Gurmukhi}\p{Script=Gujarati}\p{Script=Oriya}\p{Script=Tamil}\p{Script=Telugu}\p{Script=Kannada}\p{Script=Malayalam}\p{Script=Sinhala}\p{Script=Khmer}\p{Script=Myanmar}\p{Script=Mongolian}\p{Script=Tibetan}]$/u;

/**
 * The text a person sees: characters that draw nothing are removed, while
 * joiners that emoji and scripts need stay.
 */
export function readableText(text: string): string {
  if (!text || !MAY_NEED_CLEANING.test(text)) return text;

  return text
    .replace(/\u200B+/g, (run, offset: number, whole: string) =>
      separatesWords(
        lastCharBefore(whole, offset),
        firstCharAt(whole, offset + run.length),
        whole,
        offset,
        run.length,
      )
        ? " "
        : "",
    )
    .replace(ALWAYS_INVISIBLE, "")
    .replace(SELECTOR_OR_MARK_RUN, "")
    .replace(VARIATION_SELECTOR_RUN, (run, offset: number, whole: string) =>
      Array.from(run).length === 1 &&
      CARRIES_VARIATION.test(lastCharBefore(whole, offset))
        ? run
        : "",
    )
    .replace(JOINER_RUN, (run, offset: number, whole: string) => {
      if (run.length !== 1) return "";
      const before = lastCharBefore(whole, offset);
      const after = firstCharAt(whole, offset + 1);
      if (SCRIPT_USING_JOINERS.test(before) || SCRIPT_USING_JOINERS.test(after))
        return run;
      if (
        run === "\u200D" &&
        EMOJI_BEFORE_JOINER.test(before) &&
        EMOJI_AFTER_JOINER.test(after)
      )
        return run;
      return "";
    });
}

// A zero-width space ends a word when it follows closing punctuation or
// precedes opening punctuation, or when whole words of four letters or more stand on both sides; a shorter
// piece is read as part of one word. Scripts written without spaces are not
// split.
function separatesWords(
  before: string,
  after: string,
  whole: string,
  offset: number,
  length: number,
) {
  if (WRITTEN_WITHOUT_SPACES.test(before) || WRITTEN_WITHOUT_SPACES.test(after))
    return false;
  if (insideAddress(whole, offset, length)) return false;
  const beforeIsWord = WORD_CHARACTER.test(before);
  const afterIsWord = WORD_CHARACTER.test(after);
  if (beforeIsWord !== afterIsWord) {
    return beforeIsWord ? OPENING_MARK.test(after) : CLOSING_MARK.test(before);
  }
  if (!beforeIsWord) return false;
  return (
    wordLength(
      Array.from(whole.slice(Math.max(0, offset - 8), offset)).reverse(),
    ) >= 4 &&
    wordLength(Array.from(whole.slice(offset + length, offset + length + 8))) >=
      4
  );
}

// A web or mail address has no spaces in it.
function insideAddress(whole: string, offset: number, length: number) {
  const start = Math.max(0, offset - 80);
  const lead = whole.slice(start, offset);
  const tail = whole.slice(offset + length, offset + length + 80);
  return (
    /[/@]\S*$/.test(lead) ||
    /^\S*[/@]/.test(tail) ||
    /(?:^|\s)(?:https?|ftp|mailto):\S*$/i.test(lead)
  );
}

function wordLength(chars: string[]) {
  const end = chars.findIndex((char) => !WORD_CHARACTER.test(char));
  return end === -1 ? chars.length : end;
}

function lastCharBefore(text: string, offset: number) {
  const chars = Array.from(text.slice(Math.max(0, offset - 2), offset));
  return chars[chars.length - 1] ?? "";
}

function firstCharAt(text: string, offset: number) {
  return Array.from(text.slice(offset, offset + 2))[0] ?? "";
}
