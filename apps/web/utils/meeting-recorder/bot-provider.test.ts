import { describe, expect, it } from "vitest";
import { BRAND_NAME } from "@/utils/branding";
import { getMeetingBotDisplayName } from "@/utils/meeting-recorder/bot-provider";

describe("getMeetingBotDisplayName", () => {
  it("identifies the notetaker by the owner's first name", () => {
    expect(
      getMeetingBotDisplayName({
        ownerName: "Barbara Dalavecchia",
        ownerEmail: "barbara@example.com",
      }),
    ).toBe(`Barbara's ${BRAND_NAME} Notetaker`);
  });

  it("uses the owner's email when their profile has no name", () => {
    expect(
      getMeetingBotDisplayName({
        ownerName: null,
        ownerEmail: "barbara@example.com",
      }),
    ).toBe(`barbara@example.com's ${BRAND_NAME} Notetaker`);
  });

  it("stays within Recall's display-name limit", () => {
    const displayName = getMeetingBotDisplayName({
      ownerName: "B".repeat(101),
      ownerEmail: "barbara@example.com",
    });

    expect(displayName).toHaveLength(100);
    expect(displayName.endsWith(`'s ${BRAND_NAME} Notetaker`)).toBe(true);
  });

  it("does not split an astral Unicode character at the display-name limit", () => {
    const suffix = `'s ${BRAND_NAME} Notetaker`;
    // Place the astral character across the cut so it must be dropped whole.
    const ownerPrefix = "B".repeat(100 - suffix.length - 1);
    const displayName = getMeetingBotDisplayName({
      ownerName: `${ownerPrefix}😀`,
      ownerEmail: "barbara@example.com",
    });

    expect(displayName).toBe(`${ownerPrefix}${suffix}`);
    expect(displayName).toHaveLength(99);
  });
});
