import { describe, expect, it } from "vitest";
import { workflowContentSchema } from "@/utils/workflows/body";

const base = {
  name: "Plan",
  kind: "workflow" as const,
  trigger: { type: "hand" as const },
  steps: [{ id: "s1", do: "find" as const, instruction: "Open invoices" }],
};

describe("workflowContentSchema", () => {
  it("takes words of at least one character", () => {
    expect(workflowContentSchema.safeParse(base).success).toBe(true);
    expect(
      workflowContentSchema.safeParse({
        ...base,
        steps: [{ id: "s1", do: "find", instruction: "" }],
      }).success,
    ).toBe(false);
  });

  it("takes empty words only for a kept post or invite step", () => {
    for (const kind of ["post", "invite"] as const) {
      expect(
        workflowContentSchema.safeParse({
          ...base,
          steps: [{ id: "s1", do: kind, instruction: "", to: ["channel"] }],
        }).success,
      ).toBe(true);
    }
    expect(
      workflowContentSchema.safeParse({
        ...base,
        steps: [{ id: "s1", do: "send", instruction: "", to: ["me"] }],
      }).success,
    ).toBe(false);
  });

  it("refuses the same day twice in a schedule", () => {
    const schedule = (days: number[]) => ({
      ...base,
      trigger: {
        type: "schedule" as const,
        days,
        time: "08:00",
        time_zone: "UTC",
      },
    });
    expect(workflowContentSchema.safeParse(schedule([1, 3])).success).toBe(
      true,
    );
    expect(workflowContentSchema.safeParse(schedule([1, 1])).success).toBe(
      false,
    );
  });
});
