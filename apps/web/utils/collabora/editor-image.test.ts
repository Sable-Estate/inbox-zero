import { spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

const script = path.resolve(
  import.meta.dirname,
  "../../../../docker/editor/start.sh",
);
const pem = generateKeyPairSync("rsa", { modulusLength: 2048 })
  .privateKey.export({ type: "pkcs1", format: "pem" })
  .toString();

function start(key: string | undefined) {
  const file = path.join(mkdtempSync(path.join(tmpdir(), "editor-")), "key");
  const env = {
    NODE_ENV: "test" as const,
    PATH: process.env.PATH ?? "",
    EDITOR_PROOF_KEY_FILE: file,
  };
  const withKey = key === undefined ? env : { ...env, EDITOR_PROOF_KEY: key };
  const result = spawnSync(
    "sh",
    [
      script,
      "sh",
      "-c",
      'test -z "$EDITOR_PROOF_KEY" && echo started key=gone',
    ],
    { env: withKey, encoding: "utf8" },
  );
  return { file, result };
}

describe("editor start step", () => {
  it("writes a key with real line breaks, readable by its owner only, and starts the command", () => {
    const { file, result } = start(pem);
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe("started key=gone");
    expect(readFileSync(file, "utf8")).toBe(`${pem.trim()}\n`);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it("accepts the key with line breaks written as \\n", () => {
    const { file, result } = start(pem.trim().replaceAll("\n", "\\n"));
    expect(result.status).toBe(0);
    expect(readFileSync(file, "utf8")).toBe(`${pem.trim()}\n`);
  });

  const header = "-----BEGIN RSA PRIVATE KEY-----";
  const footer = "-----END RSA PRIVATE KEY-----";

  it.each([
    undefined,
    "",
    "not a key",
    `${header}\nSECRETMARKER!!\n${footer}`,
    `${header}\nSECRETMARKER\n${footer}`,
  ])("stops with one plain line and never prints the key (%s)", (key) => {
    const { result } = start(key);
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr.trim().split("\n")).toHaveLength(1);
    expect(result.stderr).not.toContain("SECRETMARKER");
    expect(result.stderr).not.toContain("not a key");
  });
});
