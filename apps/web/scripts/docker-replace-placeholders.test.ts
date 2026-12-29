import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

const SCRIPTS_DIR = path.resolve(
  import.meta.dirname,
  "../../../docker/scripts",
);
const SETTING_COUNT = 15;
const FILE_COUNT = 300;

const placeholderOf = (n: number) =>
  `NEXT_PUBLIC_SETTING_${String(n).padStart(2, "0")}_PLACEHOLDER`;
// Odd settings are used with the http:// form that Next.js gives URLs.
const spelledOf = (n: number) =>
  n % 2 ? `http://${placeholderOf(n)}` : placeholderOf(n);

const ENV: Record<string, string> = {
  NEXT_PUBLIC_SETTING_01: "https://mail.example.com",
  NEXT_PUBLIC_SETTING_02: "a|b&c\\d\\n&&||\\\\",
  NEXT_PUBLIC_SETTING_03: "",
  // Looks like a later placeholder, then an earlier one, then itself.
  NEXT_PUBLIC_SETTING_04: placeholderOf(9),
  NEXT_PUBLIC_SETTING_05: placeholderOf(1),
  NEXT_PUBLIC_SETTING_06: `http://${placeholderOf(6)}`,
  NEXT_PUBLIC_SETTING_07: "Ünïcode ✓ value with spaces",
  NEXT_PUBLIC_SETTING_08: "x".repeat(300),
  NEXT_PUBLIC_SETTING_09: "G-EXAMPLE123",
  NEXT_PUBLIC_SETTING_10: "$HOME `id` \"quoted\" 'single'",
  NEXT_PUBLIC_SETTING_11: "/",
  NEXT_PUBLIC_SETTING_12: "a.b*c[d]^e$",
  // Settings 13 and 14 are not set at all.
  NEXT_PUBLIC_SETTING_15: "https://15.example.com",
};

const roots: string[] = [];
afterAll(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

const SH_PATH = fs.realpathSync("/bin/sh");
const BUSYBOX_PATH = ["/bin/busybox", "/usr/bin/busybox"].find((candidate) =>
  fs.existsSync(candidate),
);
const IS_ROOT = process.getuid?.() === 0;
const UNPRIVILEGED = { uid: 65_534, gid: 65_534 };

describe("replace-next-public-placeholders.sh", () => {
  it("gives the same files as running replace-placeholder.sh once per setting", () => {
    const oldRoot = buildTree();
    const newRoot = buildTree();

    const oldStart = performance.now();
    runOldWay(oldRoot);
    const oldMs = performance.now() - oldStart;
    const newStart = performance.now();
    runNewWay(newRoot);
    const newMs = performance.now() - newStart;
    console.log(
      `${FILE_COUNT} files, ${SETTING_COUNT} settings: old way ${Math.round(oldMs)} ms, new way ${Math.round(newMs)} ms`,
    );

    expect(listFiles(oldRoot)).toEqual(listFiles(newRoot));
    for (const file of listFiles(oldRoot)) {
      const before = fs.readFileSync(path.join(oldRoot, file));
      const after = fs.readFileSync(path.join(newRoot, file));
      if (!before.equals(after)) {
        throw new Error(`${file} differs between the old and new way`);
      }
    }
  }, 120_000);

  it("really changed the files", () => {
    const root = buildTree();
    const before = fs.readFileSync(path.join(root, "apps/web/.next/f0.js"));
    runNewWay(root);
    const after = fs.readFileSync(path.join(root, "apps/web/.next/f0.js"));
    expect(after.equals(before)).toBe(false);
    expect(after.toString()).not.toMatch(/NEXT_PUBLIC_SETTING_01_PLACEHOLDER/);
    expect(after.toString()).toContain("https://mail.example.com");
  });

  it("does nothing when the build holds no placeholder", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "placeholders-"));
    roots.push(root);
    fs.mkdirSync(path.join(root, "apps/web/.next"), { recursive: true });
    fs.writeFileSync(path.join(root, "apps/web/.next/a.js"), "plain");
    runNewWay(root);
    expect(
      fs.readFileSync(path.join(root, "apps/web/.next/a.js"), "utf8"),
    ).toBe("plain");
  });
});

describe("replace-next-public-placeholders.sh without shell tools", () => {
  it("replaces every placeholder with a PATH that holds only node and sh", () => {
    const root = buildTree();
    const expected = buildTree();
    runNewWay(expected);

    const result = runBare(root, [SH_PATH, scriptPath()]);

    expect(result.status).toBe(0);
    expect(listFiles(root)).toEqual(listFiles(expected));
    for (const file of listFiles(expected)) {
      const same = fs
        .readFileSync(path.join(root, file))
        .equals(fs.readFileSync(path.join(expected, file)));
      if (!same) throw new Error(`${file} differs without shell tools`);
    }
    expect(
      fs.readFileSync(path.join(root, "apps/web/.next/f0.js"), "utf8"),
    ).toContain("https://mail.example.com");
  }, 120_000);

  it.skipIf(!BUSYBOX_PATH)(
    "runs under BusyBox sh",
    () => {
      const root = buildTree();

      const result = runBare(root, [BUSYBOX_PATH ?? "", "sh", scriptPath()]);

      expect(result.status).toBe(0);
      expect(
        fs.readFileSync(path.join(root, "apps/web/.next/f0.js"), "utf8"),
      ).toContain("https://mail.example.com");
    },
    120_000,
  );

  it("exits 0 and says so when the build holds no placeholder", () => {
    const root = emptyBuild();
    fs.writeFileSync(path.join(root, "apps/web/.next/a.js"), "plain");

    const result = runBare(root, [SH_PATH, scriptPath()]);

    expect(result.status).toBe(0);
    expect(result.stdout.trim().split("\n")).toHaveLength(1);
    expect(result.stdout).toMatch(/no .*placeholder/i);
  });

  it("skips a folder that is missing", () => {
    const root = emptyBuild();
    fs.rmSync(path.join(root, "apps/web/public"), { recursive: true });
    fs.writeFileSync(
      path.join(root, "apps/web/.next/a.js"),
      `x="${placeholderOf(1)}"`,
    );

    const result = runBare(root, [SH_PATH, scriptPath()]);

    expect(result.status).toBe(0);
    expect(
      fs.readFileSync(path.join(root, "apps/web/.next/a.js"), "utf8"),
    ).toBe('x="https://mail.example.com"');
  });

  it("leaves symbolic links inside the folders alone", () => {
    const root = emptyBuild();
    const outside = path.join(root, "outside.js");
    fs.writeFileSync(outside, placeholderOf(2));
    fs.symlinkSync(outside, path.join(root, "apps/web/.next/link.js"));
    fs.writeFileSync(path.join(root, "apps/web/.next/a.js"), placeholderOf(1));

    const result = runBare(root, [SH_PATH, scriptPath()]);

    expect(result.status).toBe(0);
    expect(fs.readFileSync(outside, "utf8")).toBe(placeholderOf(2));
  });

  it("exits 1 when a file cannot be read", () => {
    const root = emptyBuild();
    fs.writeFileSync(path.join(root, "apps/web/.next/ok.js"), placeholderOf(1));
    const locked = path.join(root, "apps/web/.next/locked.js");
    fs.writeFileSync(locked, placeholderOf(1));
    fs.chmodSync(locked, 0o000);

    const result = runBare(root, [SH_PATH, scriptPath()], true);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("locked.js");
  });

  it("exits 1 when a file cannot be written", () => {
    const root = emptyBuild();
    const readOnly = path.join(root, "apps/web/.next/read-only.js");
    fs.writeFileSync(readOnly, placeholderOf(1));
    fs.chmodSync(readOnly, 0o444);

    const result = runBare(root, [SH_PATH, scriptPath()], true);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("read-only.js");
  });

  it("exits 1 when a folder cannot be read", () => {
    const root = emptyBuild();
    fs.mkdirSync(path.join(root, "apps/web/.next/locked"));
    fs.chmodSync(path.join(root, "apps/web/.next/locked"), 0o000);

    const result = runBare(root, [SH_PATH, scriptPath()], true);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("locked");
  });
});

describe("replace-next-public-placeholders.sh and the address in lower case", () => {
  // new URL() writes the host name of the address placeholder in lower case.
  const LOWER = "next_public_base_url_placeholder";

  it("replaces the lower-case address in .html, .rsc and .js files", () => {
    const root = emptyBuild();
    const dir = path.join(root, "apps/web/.next/server/app");
    fs.mkdirSync(dir, { recursive: true });
    const text = (base: string) =>
      JSON.stringify({ url: `${base}/login`, host: base });
    const row = (value: string) =>
      `2b:T${Buffer.byteLength(value).toString(16)},${value}`;

    fs.writeFileSync(
      path.join(dir, "page.js"),
      `var a="http://${LOWER}/x",b="${LOWER}";`,
    );
    fs.writeFileSync(
      path.join(dir, "page.rsc"),
      `0:{"b":"build"}\n${row(text(`http://${LOWER}`))}`,
    );
    fs.writeFileSync(
      path.join(dir, "page.html"),
      `<html><body><a href="http://${LOWER}/">x</a><script>self.__next_f.push(${JSON.stringify([1, row(text(`http://${LOWER}`))])})</script></body></html>`,
    );

    const result = spawnSync(scriptPath(), [], {
      cwd: root,
      env: {
        ...runEnv(),
        NEXT_PUBLIC_BASE_URL: "https://mail.example.com:8443/app",
      },
      encoding: "utf8",
    });

    expect(result.status).toBe(0);
    expect(fs.readFileSync(path.join(dir, "page.js"), "utf8")).toBe(
      'var a="https://mail.example.com:8443/x",b="mail.example.com";',
    );
    const rsc = fs.readFileSync(path.join(dir, "page.rsc"), "utf8");
    expect(rsc).not.toContain(LOWER);
    expect(rsc).toContain(row(text("https://mail.example.com:8443")));
    const html = fs.readFileSync(path.join(dir, "page.html"), "utf8");
    expect(html).not.toContain(LOWER);
    expect(html).toContain('<a href="https://mail.example.com:8443/">');
  });

  it.each([
    ["empty", ""],
    ["not an address", "not a url"],
    ["not a web address", "mailto:team@example.com"],
  ])("leaves the lower-case address and exits 0 when the address is %s", (_name, address) => {
    const root = emptyBuild();
    const file = path.join(root, "apps/web/.next/page.js");
    fs.writeFileSync(file, `var a="http://${LOWER}/",b="${placeholderOf(2)}";`);

    const result = spawnSync(scriptPath(), [], {
      cwd: root,
      env: { ...runEnv(), NEXT_PUBLIC_BASE_URL: address },
      encoding: "utf8",
    });

    expect(result.status).toBe(0);
    expect(fs.readFileSync(file, "utf8")).toBe(
      `var a="http://${LOWER}/",b="${ENV.NEXT_PUBLIC_SETTING_02}";`,
    );
  });
});

function scriptPath() {
  return path.join(SCRIPTS_DIR, "replace-next-public-placeholders.sh");
}

// Runs the interpreter with a PATH that holds links to node and the shell only.
function runBare(root: string, command: string[], unprivileged = false) {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), "bare-path-"));
  roots.push(bin);
  fs.chmodSync(bin, 0o755);
  fs.symlinkSync(process.execPath, path.join(bin, "node"));
  fs.symlinkSync(SH_PATH, path.join(bin, "sh"));

  // Root reads every file, so a file only fails to open when the run is not root.
  const asOtherUser: { uid?: number; gid?: number } =
    unprivileged && IS_ROOT ? UNPRIVILEGED : {};
  if (asOtherUser.uid !== undefined) giveTo(root, asOtherUser.uid);

  const [program, ...args] = command;
  const result = spawnSync(program, args, {
    cwd: root,
    env: envWith(bin),
    encoding: "utf8",
    ...asOtherUser,
  });
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

function giveTo(root: string, uid: number) {
  fs.chmodSync(root, 0o755);
  for (const entry of fs.readdirSync(root, {
    recursive: true,
    encoding: "utf8",
  })) {
    fs.lchownSync(path.join(root, entry), uid, uid);
  }
  fs.lchownSync(root, uid, uid);
}

function emptyBuild() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "placeholders-"));
  roots.push(root);
  fs.mkdirSync(path.join(root, "apps/web/.next"), { recursive: true });
  fs.mkdirSync(path.join(root, "apps/web/public"), { recursive: true });
  return root;
}

function runOldWay(root: string) {
  // The loop the script ran before: one replace-placeholder.sh per setting.
  const loop = `
egrep -r -h -o 'http://NEXT_PUBLIC_[A-Z0-9_]+_PLACEHOLDER|NEXT_PUBLIC_[A-Z0-9_]+_PLACEHOLDER' apps/web/.next/ apps/web/public/ 2>/dev/null |
  sort -u |
while IFS= read -r PLACEHOLDER; do
  ENV_NAME=\${PLACEHOLDER#http://}
  ENV_NAME=\${ENV_NAME%_PLACEHOLDER}
  VALUE=$(printenv "$ENV_NAME" 2>/dev/null || true)
  "${SCRIPTS_DIR}/replace-placeholder.sh" "$PLACEHOLDER" "$VALUE"
done`;
  execFileSync("sh", ["-c", loop], { cwd: root, env: runEnv(), stdio: "pipe" });
}

function runNewWay(root: string) {
  execFileSync(
    path.join(SCRIPTS_DIR, "replace-next-public-placeholders.sh"),
    [],
    { cwd: root, env: runEnv(), stdio: "pipe" },
  );
}

function runEnv() {
  return envWith(process.env.PATH ?? "");
}

// The settings under test and a PATH; no other variable of this process.
function envWith(pathValue: string) {
  return { PATH: pathValue, ...ENV } as unknown as NodeJS.ProcessEnv;
}

function buildTree() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "placeholders-"));
  roots.push(root);

  for (let i = 0; i < FILE_COUNT; i++) {
    const dir =
      i % 3 === 0
        ? "apps/web/.next"
        : i % 3 === 1
          ? `apps/web/.next/server/app/dir-${i % 7}`
          : "apps/web/public";
    fs.mkdirSync(path.join(root, dir), { recursive: true });

    const used = [0, 1, 2].map((k) =>
      spelledOf(((i + k * 5) % SETTING_COUNT) + 1),
    );
    const kind = i % 6;
    const name = `f${i}`;
    const target = path.join(root, dir, name);

    if (kind === 0) {
      fs.writeFileSync(
        `${target}.js`,
        `var a="${used[0]}",b='${used[1]}';\nvar c="${used[2]}";${used[0]}`,
      );
    } else if (kind === 1) {
      fs.writeFileSync(`${target}.txt`, `no placeholder in file ${i}\n`);
    } else if (kind === 2) {
      const text = JSON.stringify({ url: used[0], other: used[1], n: used[2] });
      fs.writeFileSync(
        `${target}.rsc`,
        [
          `0:{"b":"build"}\n`,
          `2b:T${Buffer.byteLength(text).toString(16)},${text}`,
          `1:["$","link",null,{"href":"${used[1]}/"}]\n`,
        ].join(""),
      );
    } else if (kind === 3) {
      const text = JSON.stringify({ url: used[0], other: used[2] });
      const row = `2b:T${Buffer.byteLength(text).toString(16)},${text}`;
      fs.writeFileSync(
        `${target}.html`,
        `<html><head><link href="${used[1]}"></head><body><script>self.__next_f.push(${JSON.stringify([1, row])})</script></body></html>`,
      );
    } else if (kind === 4) {
      fs.writeFileSync(
        `${target}.bin`,
        Buffer.concat([
          Buffer.from([0, 1, 2, 255, 254, 0]),
          Buffer.from(used[0]),
          Buffer.from([0, 200, 201]),
        ]),
      );
    } else {
      fs.writeFileSync(`${target}.map`, `{"sources":["${used[0]}"]}`);
    }
  }
  return root;
}

function listFiles(root: string): string[] {
  return fs
    .readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) =>
      path.relative(root, path.join(entry.parentPath, entry.name)),
    )
    .sort();
}
