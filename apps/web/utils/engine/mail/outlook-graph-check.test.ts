import { describe, expect, it } from "vitest";
import { checkStartTime } from "@/utils/engine/mail/outlook-graph";
import { BEFORE_MARGIN_MS } from "@/utils/engine/mail/pass-types";

describe("checkStartTime", () => {
  it("covers mail received after the connection bound, a year in", () => {
    const connected = new Date("2026-01-01T00:00:00Z");
    const bound = connected.getTime() + BEFORE_MARGIN_MS;
    const now = new Date("2027-01-01T00:00:00Z");
    expect(checkStartTime(now)).toBeGreaterThan(now.getTime());
    expect(checkStartTime(now)).toBeGreaterThan(bound);
  });
});
