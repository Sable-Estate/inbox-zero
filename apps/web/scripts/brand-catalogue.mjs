#!/usr/bin/env node
/**
 * Swap the old product name for the {BRAND_NAME} placeholder in the app
 * catalogues, on both the source text and the translations, so no sentence is
 * translated again and no language falls back to English.
 *
 * Only `messages.po` is touched: the landing catalogues belong to pages that
 * are hidden. Run with: pnpm --filter inbox-zero-ai brand:catalogue
 */
import fs from "node:fs";
import path from "node:path";

const LOCALES_DIR = path.join(import.meta.dirname, "..", "locales");
const OLD_NAME = "Inbox Zero";
const PLACEHOLDER = "{BRAND_NAME}";

export function rewriteCatalogue(text) {
  let entries = 0;
  const lines = text.split("\n").map((line) => {
    if (/^msgid /.test(line)) entries++;
    if (!/^(msgid|msgstr)/.test(line)) return line;
    return line.replaceAll(OLD_NAME, PLACEHOLDER);
  });
  return { text: lines.join("\n"), entries };
}

const changed = [];
for (const locale of fs.readdirSync(LOCALES_DIR).sort()) {
  const file = path.join(LOCALES_DIR, locale, "messages.po");
  if (!fs.existsSync(file)) continue;
  const before = fs.readFileSync(file, "utf8");
  const { text, entries } = rewriteCatalogue(before);
  const beforeEntries = before.split("\n").filter((l) => /^msgid /.test(l)).length;
  if (entries !== beforeEntries) {
    throw new Error(`${locale}: entry count changed ${beforeEntries} -> ${entries}`);
  }
  if (text !== before) {
    fs.writeFileSync(file, text);
    const swapped = (before.match(/Inbox Zero/g) ?? []).length;
    changed.push(`${locale}/messages.po: ${swapped} name swaps, ${entries} entries`);
  }
}

console.log(changed.length ? changed.join("\n") : "no catalogue changed");
console.log(`catalogues updated: ${changed.length}`);
