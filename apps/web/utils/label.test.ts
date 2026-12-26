import { describe, expect, it } from "vitest";
import { BRAND_NAME } from "@/utils/branding";
import {
  inboxZeroLabels,
  LEGACY_PARENT_LABEL,
  PARENT_LABEL,
  PARENT_LABEL_NAMES,
  resolveParentLabelName,
  systemLabelName,
  systemLabelNames,
} from "@/utils/label";

describe("system labels", () => {
  it("gives a mailbox that has none the brand label", () => {
    expect(resolveParentLabelName([])).toBe(BRAND_NAME);
    expect(resolveParentLabelName([undefined, "Newsletters"])).toBe(BRAND_NAME);
    expect(systemLabelName("archived")).toBe(`${BRAND_NAME}/Archived`);
  });

  it("reuses a label from before the rename instead of making a second one", () => {
    const existing = [
      LEGACY_PARENT_LABEL,
      `${LEGACY_PARENT_LABEL}/Archived`,
      "Follow-up",
    ];
    const parent = resolveParentLabelName(existing);
    expect(parent).toBe(LEGACY_PARENT_LABEL);
    expect(systemLabelName("archived", parent)).toBe(
      `${LEGACY_PARENT_LABEL}/Archived`,
    );
  });

  it("finds a system label under either name", () => {
    const names = systemLabelNames("processed");
    expect(names).toEqual(
      PARENT_LABEL_NAMES.map((parent) => `${parent}/Processed`),
    );
    expect(names).toContain(`${LEGACY_PARENT_LABEL}/Processed`);
    expect(names).toContain(`${BRAND_NAME}/Processed`);
  });

  it("keeps the parent label names free of duplicates", () => {
    expect(new Set(PARENT_LABEL_NAMES).size).toBe(PARENT_LABEL_NAMES.length);
    expect(PARENT_LABEL).toBe(BRAND_NAME);
    expect(PARENT_LABEL_NAMES[0]).toBe(BRAND_NAME);
    expect(inboxZeroLabels.assistant.name).toBe(`${BRAND_NAME}/Assistant`);
  });
});
