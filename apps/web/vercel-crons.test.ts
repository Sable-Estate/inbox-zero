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
