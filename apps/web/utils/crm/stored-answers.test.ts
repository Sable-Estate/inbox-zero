import { describe, expect, it } from "vitest";
import { withoutStoredCrmAnswers } from "@/utils/crm/stored-answers";

const answer = {
  type: "tool-findInSalesforce",
  toolCallId: "t1",
  state: "output-available",
  input: { query: "northwind.example" },
  output: { status: "ok", records: [{ name: "Ada O'Neil" }] },
};

describe("withoutStoredCrmAnswers", () => {
  it("replaces the answer and keeps the other parts", () => {
    const parts = withoutStoredCrmAnswers([
      answer,
      { type: "text", text: "Found one contact." },
    ] as never);
    expect(JSON.stringify(parts)).not.toContain("Ada O'Neil");
    expect(parts[1]).toEqual({ type: "text", text: "Found one contact." });
    expect(parts[0]).toMatchObject({ output: { status: "not_stored" } });
  });

  it("leaves a call that has no answer yet alone", () => {
    const { output: _answered, ...rest } = answer;
    const pending = { ...rest, state: "input-available" };
    expect(withoutStoredCrmAnswers([pending] as never)).toEqual([pending]);
  });
});
