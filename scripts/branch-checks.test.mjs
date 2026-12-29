import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const script = readFileSync(
  new URL("./branch-checks.sh", import.meta.url),
  "utf8",
);
const runTsc = script.match(/run_tsc\(\) \{[\s\S]*?\n\}/)?.[0];
assert.ok(runTsc, "run_tsc function not found in branch-checks.sh");

// Runs the real run_tsc against a stub tsc that emits the given diagnostics,
// returning the normalized output the base comparison would use.
function normalize(diagnostics) {
  const root = mkdtempSync(join(tmpdir(), "branch-checks-tsc-"));
  try {
    const bin = join(root, "apps", "web", "node_modules", ".bin");
    mkdirSync(bin, { recursive: true });
    const diagnosticsFile = join(bin, "diagnostics.txt");
    writeFileSync(diagnosticsFile, diagnostics);
    const tsc = join(bin, "tsc");
    writeFileSync(tsc, `#!/bin/sh\ncat ${JSON.stringify(diagnosticsFile)}\nexit 2\n`);
    chmodSync(tsc, 0o755);
    const out = join(root, "normalized.txt");
    const program = [
      `ROOT=${JSON.stringify(root)}`,
      runTsc,
      `run_tsc ${JSON.stringify(join(root, "apps", "web"))} ${JSON.stringify(out)} || true`,
    ].join("\n");
    execFileSync("bash", ["-c", program], { timeout: 10_000 });
    return readFileSync(out, "utf8");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const message = "Type 'string' is not assignable to type 'number'.";

test("a shifted old type error in a parenthesis path is not new", () => {
  const base = normalize(`app/(app)/x.tsx(10,3): error TS2322: ${message}\n`);
  const shifted = normalize(`app/(app)/x.tsx(42,3): error TS2322: ${message}\n`);
  assert.equal(shifted, base);
  assert.ok(base.includes("app/(app)/x.tsx: error TS2322:"));
  assert.ok(!base.includes("(10,3)"));
});

test("a different message in a parenthesis path stays new", () => {
  const base = normalize(`app/(app)/x.tsx(10,3): error TS2322: ${message}\n`);
  const different = normalize(
    `app/(app)/x.tsx(42,3): error TS2345: Argument of type 'string' is not assignable to parameter of type 'number'.\n`,
  );
  assert.notEqual(different, base);
});

test("a shifted old type error in a plain path is not new", () => {
  const base = normalize(`utils/x.ts(5,1): error TS2322: ${message}\n`);
  const shifted = normalize(`utils/x.ts(99,1): error TS2322: ${message}\n`);
  assert.equal(shifted, base);
});
