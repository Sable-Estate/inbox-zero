import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { getLabelCountsCacheKey } from "@/utils/redis/label-counts-key";

describe("label counts cache key", () => {
  it("builds the per-account key", () => {
    expect(getLabelCountsCacheKey("acct-1")).toBe("label-counts:acct-1");
  });

  it("keeps the route file free of non-route exports", () => {
    const source = readFileSync("app/api/labels/counts/route.ts", "utf8");
    expect(source).not.toMatch(/export (async )?function getCacheKey/);
  });
});
