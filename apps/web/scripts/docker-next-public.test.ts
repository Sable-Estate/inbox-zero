import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { booleanString } from "@/utils/zod";

const WEB_DIR = path.resolve(import.meta.dirname, "..");
const DOCKER_DIR = path.resolve(WEB_DIR, "../../docker");
const DOCKERFILES = ["Dockerfile.prod", "Dockerfile.local"];

// These had a placeholder before the browser settings were added; they stay.
const PLACEHOLDER_FROM_BEFORE = [
  "NEXT_PUBLIC_BASE_URL",
  "NEXT_PUBLIC_BYPASS_PREMIUM_CHECKS",
  "NEXT_PUBLIC_EMAIL_SEND_ENABLED",
  "NEXT_PUBLIC_MAIL_APP_ENABLED",
  "NEXT_PUBLIC_SELF_HOSTED_LOGIN_FOOTER_TEXT",
  "NEXT_PUBLIC_CLEANER_ENABLED",
  "NEXT_PUBLIC_FOLLOW_UP_REMINDERS_ENABLED",
  "NEXT_PUBLIC_AUTO_DRAFT_DISABLED",
  "NEXT_PUBLIC_MEETING_BRIEFS_ENABLED",
  "NEXT_PUBLIC_INTEGRATIONS_ENABLED",
  "NEXT_PUBLIC_BOOKING_LINKS_ENABLED",
  "NEXT_PUBLIC_SMART_FILING_ENABLED",
  "NEXT_PUBLIC_DIGEST_ENABLED",
  "NEXT_PUBLIC_WEBHOOK_ACTION_ENABLED",
  "NEXT_PUBLIC_EXTERNAL_API_ENABLED",
  "NEXT_PUBLIC_AI_MODEL_SETTINGS_DISABLED",
];

// Booleans that a `force-static` page or its layout reads (and the components
// it imports directly). A placeholder reads as true during the build and the
// page keeps that, so these come in as a build argument alone.
const READ_BY_STATIC_PAGES = [
  "NEXT_PUBLIC_USE_AEONIK_FONT",
  "NEXT_PUBLIC_COOKIE_CONSENT_ENABLED",
];

// For tests only; the image never sets it.
const LEFT_OUT = "NEXT_PUBLIC_MAIL_ENGINE_TEST_INSPECT";

const settings = readClientSettings();

describe("NEXT_PUBLIC settings in the Docker images", () => {
  it("reads the settings of env.ts", () => {
    expect(settings.length).toBeGreaterThan(60);
    expect(settings.map((setting) => setting.name)).toContain(
      "NEXT_PUBLIC_CHAT_READ_ENABLED",
    );
    for (const name of [...PLACEHOLDER_FROM_BEFORE, ...READ_BY_STATIC_PAGES]) {
      expect(settings.map((setting) => setting.name)).toContain(name);
    }
    for (const name of READ_BY_STATIC_PAGES) {
      expect(settings.find((setting) => setting.name === name)?.isBoolean).toBe(
        true,
      );
    }
  });

  describe.each(DOCKERFILES)("%s", (file) => {
    const dockerfile = readDockerfile(file);

    it.each(settings)("has the right form for $name", ({ name, isBoolean }) => {
      const arg = dockerfile.args.get(name);
      const env = dockerfile.envs.get(name);

      if (name === LEFT_OUT) {
        expect(arg).toBeUndefined();
        expect(env).toBeUndefined();
        return;
      }

      const wantsPlaceholder =
        PLACEHOLDER_FROM_BEFORE.includes(name) ||
        (isBoolean && !READ_BY_STATIC_PAGES.includes(name));

      if (wantsPlaceholder) {
        const prefix = name === "NEXT_PUBLIC_BASE_URL" ? "http://" : "";
        expect(arg).toBe(`${prefix}${name}_PLACEHOLDER`);
        expect(env).toBe(`\${${name}}`);
      } else {
        expect(arg).toBeNull();
        expect(env).toBeUndefined();
      }
    });

    it("names no setting that env.ts does not have", () => {
      const known = new Set(settings.map((setting) => setting.name));
      for (const name of [
        ...dockerfile.args.keys(),
        ...dockerfile.envs.keys(),
      ]) {
        if (name.startsWith("NEXT_PUBLIC_")) expect(known).toContain(name);
      }
    });

    it("builds the viewer before next build", () => {
      const commands = dockerfile.text
        .split("\n")
        .filter((line) => !line.trim().startsWith("#"))
        .join("\n");
      const viewer = commands.indexOf("scripts/build-mcp-app.mjs");
      const build = commands.search(/next build/);

      expect(viewer).toBeGreaterThan(-1);
      expect(build).toBeGreaterThan(-1);
      expect(viewer).toBeLessThan(build);
    });
  });

  it("holds the same settings in both files", () => {
    const [prod, local] = DOCKERFILES.map((file) => {
      const { args, envs } = readDockerfile(file);
      return {
        args: [...args].filter(([name]) => name.startsWith("NEXT_PUBLIC_")),
        envs: [...envs].filter(([name]) => name.startsWith("NEXT_PUBLIC_")),
      };
    });

    expect(sorted(local.args)).toEqual(sorted(prod.args));
    expect(sorted(local.envs)).toEqual(sorted(prod.envs));
  });

  it.each(
    settings.filter((setting) => setting.isBoolean),
  )("reads an empty $name like an unset one", ({ schema }) => {
    expect(schema.safeParse("")).toEqual(schema.safeParse(undefined));
  });
});

function sorted(entries: [string, unknown][]) {
  return [...entries].sort(([a], [b]) => a.localeCompare(b));
}

function readDockerfile(file: string) {
  const text = fs.readFileSync(path.join(DOCKER_DIR, file), "utf8");
  const args = new Map<string, string | null>();
  const envs = new Map<string, string>();
  for (const line of text.split("\n")) {
    const arg = /^ARG ([A-Z0-9_]+)(?:="(.*)")?$/.exec(line.trim());
    if (arg) args.set(arg[1], arg[2] ?? null);
    const env = /^ENV ([A-Z0-9_]+)=(.*)$/.exec(line.trim());
    if (env) envs.set(env[1], env[2].replace(/^"|"$/g, ""));
  }
  return { text, args, envs };
}

function readClientSettings() {
  const source = fs.readFileSync(path.join(WEB_DIR, "env.ts"), "utf8");
  const start = source.indexOf("  client: {") + "  client: {".length;
  const end = source.indexOf("experimental__runtimeEnv");
  const block = source
    .slice(start, end)
    .split("\n")
    .filter((line) => !line.trim().startsWith("//"))
    .join("\n");

  return splitTopLevel(block).flatMap((entry) => {
    const match = /^\s*(NEXT_PUBLIC_[A-Z0-9_]+):([\s\S]*)$/.exec(entry);
    if (!match) return [];
    const expression = match[2].trim();
    const isBoolean = /^booleanString\b/.test(expression);
    const schema = isBoolean
      ? (new Function("z", "booleanString", `return ${expression}`)(
          z,
          booleanString,
        ) as z.ZodType)
      : (null as unknown as z.ZodType);
    return [{ name: match[1], isBoolean, schema }];
  });
}

// Splits at commas that are not inside brackets, brackets or quotes.
function splitTopLevel(block: string) {
  const parts: string[] = [];
  let depth = 0;
  let quote = "";
  let from = 0;
  for (let at = 0; at < block.length; at++) {
    const character = block[at];
    if (quote) {
      if (character === "\\") at++;
      else if (character === quote) quote = "";
    } else if (character === '"' || character === "'" || character === "`") {
      quote = character;
    } else if ("([{".includes(character)) {
      depth++;
    } else if (")]}".includes(character)) {
      depth--;
    } else if (character === "," && depth === 0) {
      parts.push(block.slice(from, at));
      from = at + 1;
    }
  }
  parts.push(block.slice(from));
  return parts;
}
