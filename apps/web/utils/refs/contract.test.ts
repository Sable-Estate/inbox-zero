import { describe, expect, it } from "vitest";
import {
  refIdSchema,
  refsCreateRequestSchema,
  refsCreateResponseSchema,
} from "./contract";

const answer = {
  refs: [
    {
      ref: "00K7Q2X",
      kind: "output",
      target_id: "out-1",
      title: null,
      subject_id: null,
      created_at: "2026-12-28T00:00:00.000Z",
    },
  ],
};

describe("refs contract", () => {
  it("parses the stand-in's answer shape", () => {
    expect(refsCreateResponseSchema.parse(answer)).toEqual(answer);
  });

  it("takes only 7 upper-case characters without I, L, O or U", () => {
    expect(refIdSchema.safeParse("00K7Q2X").success).toBe(true);
    for (const ref of [
      "00K7Q2I",
      "00K7Q2L",
      "00K7Q2O",
      "00K7Q2U",
      "00k7q2x",
      "00K7Q2",
      "00K7Q2XX",
      "",
    ]) {
      expect(refIdSchema.safeParse(ref).success).toBe(false);
    }
  });

  it("refuses an answer whose id breaks the format", () => {
    expect(
      refsCreateResponseSchema.safeParse({
        refs: [{ ...answer.refs[0], ref: "00k7q2x" }],
      }).success,
    ).toBe(false);
  });

  it("refuses an answer with an unknown kind or an empty list", () => {
    expect(
      refsCreateResponseSchema.safeParse({
        refs: [{ ...answer.refs[0], kind: "email" }],
      }).success,
    ).toBe(false);
    expect(refsCreateResponseSchema.safeParse({ refs: [] }).success).toBe(
      false,
    );
  });

  it("accepts every kind the engine takes", () => {
    for (const kind of [
      "draft",
      "scheduled_send",
      "output",
      "workflow",
      "workflow_run",
      "rule",
      "file",
    ]) {
      expect(
        refsCreateRequestSchema.safeParse({
          items: [{ kind, target_id: "t-1" }],
        }).success,
      ).toBe(true);
    }
  });

  it("bounds the request to 1-50 items", () => {
    expect(refsCreateRequestSchema.safeParse({ items: [] }).success).toBe(
      false,
    );
    expect(
      refsCreateRequestSchema.safeParse({
        items: Array.from({ length: 51 }, (_, i) => ({
          kind: "output",
          target_id: `t-${i}`,
        })),
      }).success,
    ).toBe(false);
  });
});
