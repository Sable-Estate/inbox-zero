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
