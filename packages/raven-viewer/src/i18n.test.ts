import { readdirSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { pickLocale, translator, WORDS } from "./i18n";

const appLocales = readdirSync(
  path.resolve(import.meta.dirname, "../../../apps/web/locales"),
  { withFileTypes: true },
)
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name)
  .sort();

describe("viewer words", () => {
  it("has a word list for every language of the app", () => {
    expect(Object.keys(WORDS).sort()).toEqual(appLocales);
  });

  it("keeps the placeholders of English in every language", () => {
    const placeholders = (text: string) =>
      [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
    for (const [locale, words] of Object.entries(WORDS))
      for (const [key, text] of Object.entries(words)) {
        const english = (WORDS.en as Record<string, string>)[key];
        expect(english, `${locale}.${key} exists in English`).toBeDefined();
        expect(placeholders(text as string), `${locale}.${key}`).toEqual(
          placeholders(english),
        );
      }
  });

  it("covers every word in every language", () => {
    const english = Object.keys(WORDS.en);
    for (const [locale, words] of Object.entries(WORDS))
      expect(Object.keys(words).sort(), locale).toEqual([...english].sort());
  });

  it("picks the closest language and falls back to English", () => {
    expect(pickLocale("pt-PT")).toBe("pt-BR");
    expect(pickLocale("zh-TW")).toBe("zh-CN");
    expect(pickLocale("de-AT")).toBe("de");
    expect(pickLocale("sv")).toBe("en");
    expect(translator("xx")("today")).toBe("Today");
    expect(translator("en")("validUntil", { date: "5 Jan" })).toBe(
      "Valid until 5 Jan",
    );
  });
});
