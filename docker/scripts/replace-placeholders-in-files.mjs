#!/usr/bin/env node
// Finds the build-time NEXT_PUBLIC_ placeholders in the build output and
// replaces them with the values of the environment variables they name.
// Each file is read on its own, never all at once, and rewritten once with
// every setting. Placeholders are applied one after another in sorted order,
// on the result of the one before.
//
// A folder or file that cannot be read or written ends with exit code 1.
//
// Usage: node replace-placeholders-in-files.mjs (run from the repository root)

import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { rewriteFlight, rewriteHtml } from "./replace-in-prerender.mjs";

const BUILD_OUTPUT_PATHS = ["apps/web/.next/", "apps/web/public/"];
// new URL() writes the host name of the address placeholder in lower case, so
// pages that build a URL from it hold that form as well.
const LOWER_CASE_ADDRESS = "next_public_base_url_placeholder";
const PLACEHOLDER_PATTERN = new RegExp(
  `http://NEXT_PUBLIC_[A-Z0-9_]+_PLACEHOLDER|NEXT_PUBLIC_[A-Z0-9_]+_PLACEHOLDER|${LOWER_CASE_ADDRESS}`,
  "g",
);

try {
  main();
} catch (error) {
  console.error(`Error: ${error instanceof Error ? error.message : error}`);
  process.exit(1);
}

function main() {
  const placeholders = new Set();
  const filesWithPlaceholders = [];
  for (const file of listFiles()) {
    const found = readFileSync(file).toString("latin1").match(PLACEHOLDER_PATTERN);
    if (!found) continue;
    // A match is a slice that keeps its whole file alive, so keep a copy.
    for (const placeholder of found) placeholders.add(Buffer.from(placeholder, "latin1").toString("latin1"));
    filesWithPlaceholders.push(file);
  }

  if (placeholders.size === 0) {
    console.log("No NEXT_PUBLIC placeholder found in the build output, nothing to replace.");
    return;
  }

  const replacements = [];
  // Plain code unit order, the same as `sort -u` in the C locale for ASCII.
  for (const placeholder of [...placeholders].sort()) {
    if (placeholder === LOWER_CASE_ADDRESS) continue;
    const envName = placeholder
      .replace(/^http:\/\//, "")
      .replace(/_PLACEHOLDER$/, "");
    // The shell dropped trailing newlines from command substitution.
    const value = (process.env[envName] ?? "").replace(/\n+$/, "");
    if (placeholder === value) {
      console.log(`Nothing to replace, the value is already set to ${value}.`);
      continue;
    }
    console.log(
      value
        ? `Replacing all statically built instances of ${placeholder} with ${value}.`
        : `Replacing all statically built instances of ${placeholder} with an empty value.`,
    );
    replacements.push({ placeholder, value });
  }
  if (placeholders.has(LOWER_CASE_ADDRESS)) {
    replacements.push(...lowerCaseAddressReplacements());
  }
  if (replacements.length === 0) return;

  for (const file of filesWithPlaceholders) replaceInFile(file, replacements);
}

// With the full address first, so the scheme of the placeholder goes too. An
// address that is empty or not a web address leaves the lower-case form as it
// is: it is a page address that cannot be told from a host name here.
function lowerCaseAddressReplacements() {
  let address;
  try {
    address = new URL((process.env.NEXT_PUBLIC_BASE_URL ?? "").trim());
  } catch {
    console.log("NEXT_PUBLIC_BASE_URL is not an address, the lower-case form stays.");
    return [];
  }
  if (address.protocol !== "http:" && address.protocol !== "https:") {
    console.log("NEXT_PUBLIC_BASE_URL is not a web address, the lower-case form stays.");
    return [];
  }
  console.log(`Replacing the lower-case address placeholder with ${address.origin}.`);
  return [
    { placeholder: `http://${LOWER_CASE_ADDRESS}`, value: address.origin },
    // The bare placeholder stands for a host name, so it carries no port: a
    // build-time `.host` read from it loses the port of NEXT_PUBLIC_BASE_URL.
    { placeholder: LOWER_CASE_ADDRESS, value: address.hostname },
  ];
}

// Like grep -r on folders given on the command line: a missing folder is
// skipped, a link to a folder is followed, links found inside are not.
function* listFiles() {
  for (const root of BUILD_OUTPUT_PATHS) {
    let stats;
    try {
      stats = statSync(root);
    } catch (error) {
      if (error.code === "ENOENT") continue;
      throw error;
    }
    if (stats.isDirectory()) yield* walk(root);
    else if (stats.isFile()) yield root;
  }
}

function* walk(directory) {
  const entries = readdirSync(directory, { withFileTypes: true });
  for (const entry of entries) {
    const path = `${directory}${entry.name}`;
    if (entry.isDirectory()) yield* walk(`${path}/`);
    else if (entry.isFile()) yield path;
  }
}

function replaceInFile(file, replacements) {
  let content = readFileSync(file);
  const original = content;
  const isPrerender = file.endsWith(".rsc") || file.endsWith(".html");

  for (const { placeholder, value } of replacements) {
    if (!content.includes(placeholder)) continue;
    if (!isPrerender) {
      content = replaceAll(content, placeholder, value);
      continue;
    }
    // If the rewrite fails, keep the file as it was: a stale placeholder still
    // renders, while a corrupted payload breaks the page.
    try {
      content = file.endsWith(".rsc")
        ? rewriteFlight(content, placeholder, value).bytes
        : Buffer.from(rewriteHtml(content.toString("utf8"), placeholder, value));
    } catch {
      console.error(`Warning: could not replace ${placeholder} in ${file}`);
    }
  }

  if (content !== original) writeFileSync(file, content);
}

function replaceAll(buffer, placeholder, value) {
  const from = Buffer.from(placeholder);
  const to = Buffer.from(value);
  const pieces = [];
  let last = 0;
  for (
    let index = buffer.indexOf(from);
    index !== -1;
    index = buffer.indexOf(from, last)
  ) {
    pieces.push(buffer.subarray(last, index), to);
    last = index + from.length;
  }
  pieces.push(buffer.subarray(last));
  return Buffer.concat(pieces);
}
