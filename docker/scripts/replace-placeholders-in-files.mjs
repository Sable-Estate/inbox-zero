#!/usr/bin/env node
// Replaces several build-time placeholders in many files, reading and writing
// each file once. Placeholders are applied one after another in the order
// given, on the result of the one before, as running replace-placeholder.sh
// once per placeholder does.
//
// Usage: node replace-placeholders-in-files.mjs <file-list> <placeholder>...
// <file-list> holds NUL-separated paths. Each value is read from the
// environment variable named by its placeholder.

import { readFileSync, writeFileSync } from "node:fs";
import { rewriteFlight, rewriteHtml } from "./replace-in-prerender.mjs";

const [fileListPath, ...placeholders] = process.argv.slice(2);
if (!fileListPath) {
  console.error(
    "Usage: replace-placeholders-in-files.mjs <file-list> <placeholder>...",
  );
  process.exit(1);
}

const replacements = [];
for (const placeholder of placeholders) {
  const envName = placeholder.replace(/^http:\/\//, "").replace(/_PLACEHOLDER$/, "");
  // Command substitution drops trailing newlines.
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

const files = readFileSync(fileListPath, "latin1").split("\0").filter(Boolean);
for (const file of files) {
  replaceInFile(Buffer.from(file, "latin1").toString());
}

function replaceInFile(file) {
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
