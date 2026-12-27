import { describe, expect, it } from "vitest";
import { engineQuestionSchema } from "@/utils/engine/question-schemas";

const answer = {
  ref: "ABCDEFG",
  state: "open",
  question: "Which one?",
  topic: null,
  options: [],
  estimate: true,
  answer: null,
  lasting: true,
  shared: false,
  subject_id: null,
  app: "Test app",
  created_at: "2026-12-27T00:00:00.000Z",
  replaces: null,
  replaced_by: null,
  mine: true,
  change: null,
};

describe("question response schemas", () => {
  it("refuses a missing field", () => {
    const { question: _question, ...missing } = answer;
    expect(engineQuestionSchema.safeParse(missing).success).toBe(false);
  });

  it("refuses an unknown field", () => {
    expect(
      engineQuestionSchema.safeParse({ ...answer, extra: true }).success,
    ).toBe(false);
  });
});
