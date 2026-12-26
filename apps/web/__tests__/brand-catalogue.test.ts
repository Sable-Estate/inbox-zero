import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { rewriteCatalogue } from "../scripts/brand-catalogue.mjs";

const LOCALES = path.join(import.meta.dirname, "..", "locales");
const LOCALE_LIST = fs
  .readdirSync(LOCALES)
  .filter((locale) => fs.existsSync(path.join(LOCALES, locale, "messages.po")));

function read(locale: string) {
  return fs.readFileSync(path.join(LOCALES, locale, "messages.po"), "utf8");
}

/** Entries whose source text carries the brand placeholder. */
function brandEntries(text: string) {
  return text
    .split(/\n\n+/)
    .filter((entry) => entry.includes("{BRAND_NAME}"))
    .map((entry) => {
      const msgid = /^msgid "(.*)"$/m.exec(entry)?.[1] ?? "";
      const msgstr = /^msgstr "(.*)"$/m.exec(entry)?.[1] ?? "";
      return { msgid, msgstr };
    });
}

describe("brand name in the app catalogues", () => {
  it("keeps the translated sentence and puts the new name inside it", () => {
    for (const locale of ["de", "ja"]) {
      const entries = brandEntries(read(locale)).filter((e) => e.msgstr);
      expect(
        entries.length,
        `${locale} has no translated brand entry`,
      ).toBeGreaterThan(5);

      const translated = entries.filter(
        ({ msgid, msgstr }) => msgstr !== msgid,
      );
      expect(
        translated.length,
        `${locale}: brand sentences fell back to English`,
      ).toBe(entries.length);

      const withName = entries.filter(({ msgstr }) =>
        msgstr.includes("{BRAND_NAME}"),
      );
      expect(
        withName.length,
        `${locale}: the new name is not inside the translated sentences`,
      ).toBeGreaterThanOrEqual(Math.floor(entries.length * 0.9));

      for (const { msgid, msgstr } of withName) {
        expect(msgstr, `${locale}: ${msgid}`).not.toContain("Inbox Zero");
      }
    }
  });

  it("has the same entry count in every language as the source catalogue", () => {
    const counts = new Map(
      LOCALE_LIST.map((locale) => [
        locale,
        read(locale)
          .split("\n")
          .filter((line) => line.startsWith("msgid ")).length,
      ]),
    );
    expect(
      new Set(counts.values()).size,
      JSON.stringify([...counts.entries()]),
    ).toBe(1);
    expect(counts.get("en")).toBeGreaterThan(1000);
  });

  it("holds no old product name in any language", () => {
    for (const locale of LOCALE_LIST) {
      expect(read(locale), locale).not.toContain("Inbox Zero");
      expect(read(locale), locale).not.toMatch(/getinboxzero/i);
    }
  });

  it("swaps only the name and changes nothing else", () => {
    const original =
      'msgid "Sent via Inbox Zero"\nmsgstr "Gesendet von Inbox Zero"\n';
    const { text, entries } = rewriteCatalogue(original);
    expect(text).toBe(
      'msgid "Sent via {BRAND_NAME}"\nmsgstr "Gesendet von {BRAND_NAME}"\n',
    );
    expect(entries).toBe(1);
  });

  it("leaves the landing catalogues untouched", () => {
    const landing = read("en").length;
    expect(landing).toBeGreaterThan(0);
    expect(
      fs.readFileSync(path.join(LOCALES, "en", "landing.po"), "utf8"),
    ).toContain("Inbox Zero");
  });
});
