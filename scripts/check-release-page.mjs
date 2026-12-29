#!/usr/bin/env node
// Checks that docs/release-1.md and SWITCH_ON.md say what the code says.
import { readFileSync } from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const page = readFileSync(path.join(root, "docs/release-1.md"), "utf8");
const switchOn = readFileSync(path.join(root, "SWITCH_ON.md"), "utf8");
const envTs = readFileSync(path.join(root, "apps/web/env.ts"), "utf8");

const problems = [];

const switchRows = tableRows(switchOn, "| Switch |");
const switchHeader = switchRows.shift() ?? [];
const column = (name) =>
  switchHeader.findIndex((cell) => cell.toLowerCase() === name);
const nameColumn = column("switch");
const defaultColumn = column("default");
for (const required of ["switch", "turns on", "default", "needs"]) {
  if (column(required) < 0)
    problems.push(`SWITCH_ON.md has no "${required}" column`);
}

const switchNames = new Map();
for (const row of switchRows) {
  for (const name of codeNames(row[nameColumn] ?? ""))
    switchNames.set(name, row[defaultColumn] ?? "");
}

const pageRows = tableRows(sectionOf(page, "## Switches"), "| Name |");
pageRows.shift();
for (const row of pageRows) {
  for (const name of codeNames(row[0])) {
    if (!switchNames.has(name))
      problems.push(`SWITCH_ON.md has no row for ${name}, named on the page`);
  }
}

for (const [name, cell] of switchNames) {
  const declared = declarationOf(name);
  if (!declared) {
    problems.push(`${name} is in SWITCH_ON.md but not declared in env.ts`);
    continue;
  }
  const expected = expectedDefault(declared);
  const said = cell.replace(/\*/g, "").trim().toLowerCase();
  if (!said.startsWith(expected) && !said.includes(`(${expected}`))
    problems.push(
      `${name}: SWITCH_ON.md says "${cell}", env.ts gives "${expected}"`,
    );
}

const wayBack = sectionOf(page, "## Way back");
if (!wayBack.includes("reads each row of a table it knows"))
  problems.push('"Way back" must say the old version "reads each row of a table it knows"');
const notRun = "read in the old code, not run";
for (const bullet of wayBack.split("\n").filter((l) => /^\s+- /.test(l))) {
  const text = bulletText(wayBack, bullet);
  if (/\/api\/cron\/|the same call|sent again|regular calls/.test(text) && !text.includes(notRun))
    problems.push(`"Way back" bullet about the regular calls is not marked "${notRun}": ${bullet.trim()}`);
}
if (!/^Restarting the calls:/m.test(wayBack))
  problems.push('"Way back" has no line "Restarting the calls:"');

const pg16 = page.split("\n\n").find((p) => p.includes("16.16")) ?? "";
if (!/\b20\d\d-\d\d-\d\d\b/.test(pg16) || !/by hand/.test(pg16))
  problems.push("the 16.16 line must say it was seen by hand, where, and the date");

if (problems.length) {
  for (const p of problems) console.log(`FAIL: ${p}`);
  process.exit(1);
}
console.log(`PASS: ${switchNames.size} switches, Way back wording, PostgreSQL 16 line`);

function sectionOf(text, heading) {
  const start = text.indexOf(`${heading}\n`);
  if (start < 0) return "";
  const rest = text.slice(start + heading.length);
  const end = rest.search(/\n## /);
  return end < 0 ? rest : rest.slice(0, end);
}

function tableRows(text, headerStart) {
  const lines = text.split("\n");
  const first = lines.findIndex((l) => l.startsWith(headerStart));
  if (first < 0) return [];
  const rows = [];
  for (const line of lines.slice(first)) {
    if (!line.startsWith("|")) break;
    if (/^\|[-| ]+\|$/.test(line)) continue;
    rows.push(line.slice(1, -1).split("|").map((c) => c.trim()));
  }
  return rows;
}

function codeNames(cell) {
  return [...cell.matchAll(/`([A-Z][A-Z0-9_]+)`/g)].map((m) => m[1]);
}

function declarationOf(name) {
  const lines = envTs.split("\n");
  const start = lines.findIndex((l) => new RegExp(`^\\s+${name}:`).test(l));
  if (start < 0) return "";
  const block = [lines[start]];
  for (const line of lines.slice(start + 1)) {
    if (/^\s+[A-Z][A-Z0-9_]*:/.test(line) || /^\s*\}/.test(line)) break;
    block.push(line);
  }
  return block.join("\n");
}

function expectedDefault(declaration) {
  const match = declaration.match(/\.default\(\s*(true|false)\s*\)/);
  if (match) return match[1] === "true" ? "on" : "off";
  return declaration.includes(".default(") ? "default" : "unset";
}

function bulletText(section, bullet) {
  const lines = section.split("\n");
  const start = lines.indexOf(bullet);
  const out = [bullet];
  for (const line of lines.slice(start + 1)) {
    if (/^\s+- /.test(line) || !/^\s{5,}\S/.test(line)) break;
    out.push(line);
  }
  return out.join(" ").replace(/\s+/g, " ");
}
