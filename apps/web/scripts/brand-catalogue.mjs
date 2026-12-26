#!/usr/bin/env node
/**
 * Swap the old product name for the {BRAND_NAME} placeholder in the app
 * catalogues, on both the source text and the translations, so no sentence is
 * translated again and no language falls back to English.
 *
 * Only `messages.po` is touched: the landing catalogues belong to pages that
 * are hidden. Run with: node apps/web/scripts/brand-catalogue.mjs
 */
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const LOCALES_DIR = path.join(import.meta.dirname, "..", "locales");
const OLD_NAME = "Inbox Zero";
const PLACEHOLDER = "{BRAND_NAME}";

const entryCount = (text) =>
  text.split("\n").filter((line) => line.startsWith("msgid ")).length;

/** Swap only the name, on both sides of every entry that carries it. */
export function rewriteCatalogue(text) {
  const swapped = text
    .split("\n")
    .map((line) =>
      /^(msgid|msgstr)/.test(line)
        ? line.replaceAll(OLD_NAME, PLACEHOLDER)
        : line,
    )
    .join("\n");
  return { text: swapped, entries: entryCount(swapped) };
}

export function updateCatalogues() {
  const changed = [];
  for (const locale of fs.readdirSync(LOCALES_DIR).sort()) {
    const file = path.join(LOCALES_DIR, locale, "messages.po");
    if (!fs.existsSync(file)) continue;
    const before = fs.readFileSync(file, "utf8");
    const { text, entries } = rewriteCatalogue(before);
    const beforeEntries = entryCount(before);
    if (entries !== beforeEntries) {
      throw new Error(
        `${locale}: entry count changed ${beforeEntries} -> ${entries}`,
      );
    }
    if (text !== before) {
      fs.writeFileSync(file, text);
      changed.push(locale);
    }
  }
  console.log(`catalogues updated: ${changed.length} ${changed.join(", ")}`);
  return changed;
}

const isDirectRun =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectRun) updateCatalogues();
