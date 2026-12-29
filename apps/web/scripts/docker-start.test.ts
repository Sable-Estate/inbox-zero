import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

const SCRIPTS_DIR = path.resolve(
  import.meta.dirname,
  "../../../docker/scripts",
);

const roots: string[] = [];
afterAll(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

type Prisma = { exitCode: number; message?: string };

const DATABASE = { DATABASE_URL: "postgresql://user@db.example:5432/app" };

describe("start.sh", () => {
  it.each([
    ["a failed migration", 1, "Error: P3009 migrate found failed migrations"],
    [
      "a migration that is still open",
      1,
      "Error: P3009 migration not finished",
    ],
    ["a lock held by another copy", 1, "Error: P1002 advisory lock timed out"],
    ["a database out of reach", 1, "Error: P1001 can't reach the database"],
    ["the time limit (124)", 124, ""],
    ["the time limit (143)", 143, ""],
    ["another exit code", 7, "Error: something else"],
  ])("stops after %s and starts no server", (_name, exitCode, message) => {
    const run = start({ env: DATABASE, prisma: { exitCode, message } });

    expect(run.status).toBe(exitCode);
    expect(run.serverStarted).toBe(false);
    expect(run.prismaCalls).toHaveLength(1);
  });

  it("starts the server after good migrations", () => {
    const run = start({ env: DATABASE, prisma: { exitCode: 0 } });

    expect(run.status).toBe(0);
    expect(run.serverStarted).toBe(true);
    expect(run.prismaCalls).toEqual([
      expect.stringContaining("migrate deploy"),
    ]);
  });

  it("starts the server with no database address and runs no migration", () => {
    const run = start({ env: {}, prisma: { exitCode: 1 } });

    expect(run.status).toBe(0);
    expect(run.serverStarted).toBe(true);
    expect(run.prismaCalls).toEqual([]);
  });

  it("starts the server when migrations are skipped, whatever the database does", () => {
    const run = start({
      env: { ...DATABASE, SKIP_DB_MIGRATIONS: "true" },
      prisma: { exitCode: 1 },
    });

    expect(run.status).toBe(0);
    expect(run.serverStarted).toBe(true);
    expect(run.prismaCalls).toEqual([]);
  });

  it("does not skip migrations for any other value", () => {
    const run = start({
      env: { ...DATABASE, SKIP_DB_MIGRATIONS: "false" },
      prisma: { exitCode: 1 },
    });

    expect(run.status).toBe(1);
    expect(run.serverStarted).toBe(false);
  });
});

describe("migrate.sh", () => {
  it.each([
    [1, "Migration failed with exit code 1"],
    [124, "time limit"],
    [143, "time limit"],
  ])("ends with exit code %i and says so", (exitCode, text) => {
    const run = start({
      script: "migrate.sh",
      env: DATABASE,
      prisma: { exitCode },
    });

    expect(run.status).toBe(exitCode);
    expect(run.output).toContain(text);
    expect(run.serverStarted).toBe(false);
  });

  it("ends well after good migrations and with no database address", () => {
    expect(
      start({ script: "migrate.sh", env: DATABASE, prisma: { exitCode: 0 } })
        .status,
    ).toBe(0);
    expect(
      start({ script: "migrate.sh", env: {}, prisma: { exitCode: 1 } }).status,
    ).toBe(0);
  });
});

function start({
  script = "start.sh",
  env,
  prisma,
}: {
  script?: string;
  env: Record<string, string>;
  prisma: Prisma;
}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "docker-start-"));
  roots.push(root);

  const scripts = path.join(root, "docker", "scripts");
  fs.cpSync(SCRIPTS_DIR, scripts, { recursive: true });
  for (const file of fs.readdirSync(scripts)) {
    const target = path.join(scripts, file);
    fs.writeFileSync(
      target,
      fs.readFileSync(target, "utf8").replaceAll("/app/", `${root}/`),
    );
    fs.chmodSync(target, 0o755);
  }

  const bin = path.join(root, "bin");
  fs.mkdirSync(bin);
  const calls = path.join(root, "prisma-calls");
  const server = path.join(root, "server-started");
  standIn(
    bin,
    "prisma",
    `echo "$*" >> "${calls}"\n${
      prisma.message ? `echo "${prisma.message}" >&2\n` : ""
    }exit ${prisma.exitCode}`,
  );
  standIn(
    bin,
    "node",
    `case "$1" in\n*server.js) touch "${server}" ;;\nesac\nexit 0`,
  );
  standIn(bin, "wget", "exit 1");

  const result = spawnSync("sh", [path.join(scripts, script)], {
    cwd: root,
    env: {
      PATH: `${bin}:/usr/bin:/bin`,
      ...env,
    } as unknown as NodeJS.ProcessEnv,
    encoding: "utf8",
    timeout: 30_000,
  });

  return {
    status: result.status,
    output: `${result.stdout}${result.stderr}`,
    serverStarted: fs.existsSync(server),
    prismaCalls: fs.existsSync(calls)
      ? fs.readFileSync(calls, "utf8").split("\n").filter(Boolean)
      : [],
  };
}

function standIn(bin: string, name: string, body: string) {
  const file = path.join(bin, name);
  fs.writeFileSync(file, `#!/bin/sh\n${body}\n`);
  fs.chmodSync(file, 0o755);
}
