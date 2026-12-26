import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const repoRoot = path.resolve(import.meta.dirname, "../../..");

function read(file: string) {
  return readFileSync(path.join(repoRoot, file), "utf8");
}

describe("workflow runner schedule", () => {
  it("runs once a minute in vercel.json", () => {
    const { crons } = JSON.parse(read("apps/web/vercel.json")) as {
      crons: { path: string; schedule: string }[];
    };
    const entries = crons.filter((c) => c.path === "/api/cron/workflows");

    expect(entries).toEqual([
      { path: "/api/cron/workflows", schedule: "* * * * *" },
    ]);
    expect(crons.find((c) => c.path === "/api/cron/mail-work")?.schedule).toBe(
      "* * * * *",
    );
  });

  it("runs once a minute in docker-compose.yml", () => {
    const compose = read("docker-compose.yml");

    expect(compose.match(/api\/cron\/workflows'/g)).toHaveLength(1);
    expect(compose).toContain("api/cron/mail-work'");
    expect(sleepAfter(compose, "api/cron/workflows'")).toBe("sleep 60");
  });

  it("runs once a minute in the Helm chart", () => {
    const values = read("charts/inbox-zero/values.yaml");

    expect(values.match(/path: \/api\/cron\/workflows$/gm)).toHaveLength(1);
    expect(jobSchedule(values, "workflows")).toBe('"* * * * *"');
  });

  it("is listed in the self-hosting guide, table and examples", () => {
    const guide = read("docs/hosting/self-hosting.mdx");

    expect(guide).toMatch(/\| Every minute \| `\/api\/cron\/workflows` \|/);
    expect(guide).toContain(
      '* * * * * curl -s -X GET "https://yourdomain.com/api/cron/workflows"',
    );
    expect(guide).toContain("## Workflows");
  });

  it("is named next to the engine in SWITCH_ON.md", () => {
    expect(read("SWITCH_ON.md")).toContain("GET /api/cron/workflows");
  });
});

function sleepAfter(text: string, marker: string) {
  const rest = text.slice(text.indexOf(marker));
  return rest.match(/sleep \d+/)?.[0];
}

function jobSchedule(values: string, job: string) {
  const block = values.match(
    new RegExp(`^    ${job}:\\n      schedule: (.+)$`, "m"),
  );
  return block?.[1];
}
