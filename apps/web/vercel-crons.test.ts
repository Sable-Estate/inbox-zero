import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

describe("vercel.json crons", () => {
  it("schedules storage-sync, which provisions Raven Drive for existing people", () => {
    const config = JSON.parse(
      readFileSync(join(import.meta.dirname, "vercel.json"), "utf8"),
    ) as { crons: { path: string; schedule: string }[] };
    expect(config.crons.map((cron) => cron.path)).toContain(
      "/api/cron/storage-sync",
    );
  });
});

describe("engine crons", () => {
  const root = join(import.meta.dirname, "..", "..");
  const files = [
    "apps/web/vercel.json",
    "charts/inbox-zero/values.yaml",
    "docker-compose.yml",
    "docs/hosting/self-hosting.mdx",
  ];

  it.each(
    files,
  )("%s names engine-mail, engine-sync and engine-calendar", (file) => {
    const text = readFileSync(join(root, file), "utf8");
    expect(text).toContain("/api/cron/engine-mail");
    expect(text).toContain("/api/cron/engine-sync");
    expect(text).toContain("/api/cron/engine-calendar");
  });

  it.each(files)("%s names imap-sync", (file) => {
    const text = readFileSync(join(root, file), "utf8");
    expect(text).toContain("/api/cron/imap-sync");
  });
});

describe("mail crons", () => {
  const root = join(import.meta.dirname, "..", "..");
  const files = [
    "apps/web/vercel.json",
    "charts/inbox-zero/values.yaml",
    "docker-compose.yml",
    "docs/hosting/self-hosting.mdx",
  ];
  const read = (file: string) => readFileSync(join(root, file), "utf8");

  it.each(files)("%s runs mail-work and the daily mail check", (file) => {
    const text = read(file);
    expect(text).toContain("/api/cron/mail-work");
    expect(text).toContain("/api/cron/mail-daily-check");
  });

  it("runs mail-work every minute and the daily check once a day", () => {
    const { crons } = JSON.parse(read("apps/web/vercel.json")) as {
      crons: { path: string; schedule: string }[];
    };
    const schedule = (path: string) =>
      crons.find((cron) => cron.path === path)?.schedule;
    expect(schedule("/api/cron/mail-work")).toBe("* * * * *");
    expect(schedule("/api/cron/mail-daily-check")).toBe("15 5 * * *");

    const values = read("charts/inbox-zero/values.yaml");
    expect(values).toMatch(
      /mail-work:\n\s+schedule: "\* \* \* \* \*"\n\s+path: \/api\/cron\/mail-work/,
    );
    expect(values).toMatch(
      /mail-daily-check:\n\s+schedule: "15 5 \* \* \*"\n\s+path: \/api\/cron\/mail-daily-check/,
    );

    expect(read("docker-compose.yml")).toMatch(
      /sleep 300\n\s+while true; do\n(?:(?!done)[^\n]*\n)*?[^\n]*cron\/mail-daily-check[^\n]*\n\s+sleep 86400/,
    );
    expect(read("docs/hosting/self-hosting.mdx")).toContain(
      '15 5 * * * curl -s -X GET "https://yourdomain.com/api/cron/mail-daily-check"',
    );
  });
});

describe("worker regular calls", () => {
  const root = join(import.meta.dirname, "..", "..");
  const read = (file: string) => readFileSync(join(root, file), "utf8");

  async function loadList() {
    const mod = await import(
      /* @vite-ignore */ join(root, "apps/worker/src/regular-calls.mjs")
    );
    return mod.REGULAR_CALLS as {
      path: string;
      schedule: string;
      timeLimitSeconds: number;
    }[];
  }

  it("lists the same addresses and times as vercel.json, both ways", async () => {
    const { crons } = JSON.parse(read("apps/web/vercel.json")) as {
      crons: { path: string; schedule: string }[];
    };
    const list = await loadList();
    expect(list.map(({ path, schedule }) => ({ path, schedule }))).toEqual(
      crons.map(({ path, schedule }) => ({ path, schedule })),
    );
    expect(new Set(list.map((call) => call.path)).size).toBe(24);
  });

  it("limits each call to the maxDuration of its route", async () => {
    for (const call of await loadList()) {
      const route = read(`apps/web/app${call.path}/route.ts`);
      const maxDuration = Number(
        route.match(/export const maxDuration = (\d+)/)?.[1],
      );
      expect([60, 300, 800]).toContain(maxDuration);
      expect({ path: call.path, limit: call.timeLimitSeconds }).toEqual({
        path: call.path,
        limit: maxDuration,
      });
    }
  });

  it("is switched off on the Compose worker, which has its own timer", () => {
    expect(read("docker-compose.yml")).toMatch(
      /command: \["\/app\/docker\/scripts\/start-worker\.sh"\][\s\S]*?REGULAR_CALLS_ENABLED: "false"[\s\S]*?\n  cron:/,
    );
  });

  it("is switched off on the Helm worker only while the chart's cron is on", () => {
    expect(
      read("charts/inbox-zero/templates/worker-deployment.yaml"),
    ).toMatch(
      /\{\{- if \.Values\.cron\.enabled \}\}\s+- name: REGULAR_CALLS_ENABLED\s+value: "false"\s+\{\{- end \}\}/,
    );
  });
});
