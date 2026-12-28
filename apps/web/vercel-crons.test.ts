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

  it("prints every cron path in vercel.json with its schedule", () => {
    const { crons } = JSON.parse(read("apps/web/vercel.json")) as {
      crons: { path: string; schedule: string }[];
    };
    expect(crons.length).toBeGreaterThan(0);
    console.log(
      crons.map(({ path, schedule }) => `${schedule}  ${path}`).join("\n"),
    );
  });
});
