import { describe, expect, it } from "vitest";
import {
  CONTENT_RETENTION_CLOCK_MARGIN_MS,
  ONE_DAY_MS,
  effectiveContentRetentionNowMs,
  messageContentRetentionCutoffMs,
  subtractUtcMonths,
} from "./retention";

describe("message content retention dates", () => {
  it("subtracts 12 calendar months in UTC", () => {
    const nowMs = Date.UTC(2026, 11, 25, 13, 49, 1, 250);
    expect(messageContentRetentionCutoffMs(nowMs)).toBe(
      Date.UTC(2025, 11, 25, 13, 49, 1, 250),
    );
  });

  it("clamps 29 February to 28 February in a non-leap year", () => {
    const leapDay = Date.UTC(2024, 1, 29, 12, 0, 0);
    const cutoff = messageContentRetentionCutoffMs(leapDay);
    expect(cutoff).toBe(Date.UTC(2023, 1, 28, 12, 0, 0));
    expect(cutoff + ONE_DAY_MS).toBe(Date.UTC(2023, 2, 1, 12, 0, 0));
    expect(cutoff - ONE_DAY_MS).toBe(Date.UTC(2023, 1, 27, 12, 0, 0));
  });

  it("handles leap-year boundaries after 29 February", () => {
    expect(
      messageContentRetentionCutoffMs(Date.UTC(2025, 1, 28, 12, 0, 0)),
    ).toBe(Date.UTC(2024, 1, 28, 12, 0, 0));
    expect(
      messageContentRetentionCutoffMs(Date.UTC(2025, 2, 1, 12, 0, 0)),
    ).toBe(Date.UTC(2024, 2, 1, 12, 0, 0));
  });

  it("clamps shorter target months when subtracting arbitrary months", () => {
    expect(subtractUtcMonths(Date.UTC(2026, 2, 31, 8, 30, 0), 1)).toBe(
      Date.UTC(2026, 1, 28, 8, 30, 0),
    );
    expect(subtractUtcMonths(Date.UTC(2024, 2, 31, 8, 30, 0), 1)).toBe(
      Date.UTC(2024, 1, 29, 8, 30, 0),
    );
  });

  it("moves cutoff strictly earlier when the clock jumps backward", () => {
    const later = Date.UTC(2026, 6, 15, 0, 0, 0);
    const earlier = Date.UTC(2026, 5, 1, 0, 0, 0);
    expect(messageContentRetentionCutoffMs(earlier)).toBeLessThan(
      messageContentRetentionCutoffMs(later),
    );
  });

  it("caps retention time to newest synced mail plus 7 days and returns null with no synced mail", () => {
    const today = Date.UTC(2026, 11, 25, 12, 0, 0);
    expect(effectiveContentRetentionNowMs(today, null)).toBeNull();
    expect(effectiveContentRetentionNowMs(today, today)).toBe(today);
    expect(effectiveContentRetentionNowMs(today, today - 3 * ONE_DAY_MS)).toBe(
      today,
    );
    expect(
      effectiveContentRetentionNowMs(Date.UTC(2027, 11, 25, 12, 0, 0), today),
    ).toBe(today + CONTENT_RETENTION_CLOCK_MARGIN_MS);
  });
});
