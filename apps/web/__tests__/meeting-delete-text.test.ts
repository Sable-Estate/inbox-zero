import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const LOCALES_DIR = path.join(import.meta.dirname, "..", "locales");
const SPACED =
  "The summary and transcript will be permanently deleted from {BRAND_NAME}. Recap emails already sent and follow-up drafts in your mailbox will remain.";
const RUN_TOGETHER = SPACED.replace("from {BRAND_NAME}", "from{BRAND_NAME}");

function entry(locale: string, msgid: string) {
  const po = fs.readFileSync(
    path.join(LOCALES_DIR, locale, "messages.po"),
    "utf8",
  );
  const match = po.match(
    new RegExp(`msgid "${escapeRegExp(msgid)}"\\nmsgstr "(.*)"`),
  );
  return match ? match[1] : null;
}

describe("meeting delete confirmation", () => {
  const locales = fs
    .readdirSync(LOCALES_DIR)
    .filter((name) =>
      fs.existsSync(path.join(LOCALES_DIR, name, "messages.po")),
    );

  it("has a space between 'deleted from' and the name in every catalogue", () => {
    for (const locale of locales) {
      expect(entry(locale, RUN_TOGETHER), locale).toBeNull();
      expect(entry(locale, SPACED), locale).not.toBeNull();
    }
  });

  it("is translated in every language, with the name kept", () => {
    for (const locale of locales.filter((name) => name !== "en")) {
      const translated = entry(locale, SPACED);
      expect(translated, `${locale} is empty`).toBeTruthy();
      expect(translated, locale).toContain("{BRAND_NAME}");
      expect(translated, `${locale} starts with a stray quote`).not.toMatch(
        /^["\\]/,
      );
    }
  });
});

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
