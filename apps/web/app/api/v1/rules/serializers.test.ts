import { describe, expect, it } from "vitest";
import { serializeRule } from "./serializers";

// The public v1 API uses this same serializer. A short id must be added
// beside it in the MCP tools only, never inside it, or the public answer
// would leak a ref.
describe("serializeRule", () => {
  it("does not answer a ref, so the public v1 answer has none", () => {
    const rule = {
      id: "rule_1",
      name: "Label receipts",
      enabled: true,
      runOnThreads: false,
      createdAt: new Date("2026-12-28T00:00:00Z"),
      updatedAt: new Date("2026-12-28T00:00:00Z"),
      instructions: null,
      conditionalOperator: "AND",
      from: null,
      to: null,
      subject: null,
      actions: [],
    } as never;
    const serialized = serializeRule(rule);
    expect(serialized).not.toHaveProperty("ref");
    expect(serialized.id).toBe("rule_1");
  });
});
