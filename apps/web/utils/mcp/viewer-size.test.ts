import { describe, expect, it } from "vitest";
import { fitToLimit, MAX_ANSWER_CHARS } from "./viewer-size";

describe("fitToLimit", () => {
  it("leaves an answer that fits as it is", () => {
    const answer = { messages: [{ html: "<p>Hi</p>", body: "Hi" }] };
    const fitted = fitToLimit(answer);
    expect(fitted.value).toBe(answer);
    expect(fitted.truncated).toBe(false);
  });

  it("cuts the longest text until the answer is under the limit, and says so", () => {
    const answer = {
      threadId: "t",
      messages: [
        { id: "m1", html: "a".repeat(300_000), body: "short" },
        { id: "m2", html: "b".repeat(20_000), body: "other" },
      ],
    };
    const fitted = fitToLimit(answer);
    expect(JSON.stringify(fitted.value).length).toBeLessThanOrEqual(
      MAX_ANSWER_CHARS,
    );
    expect(fitted.truncated).toBe(true);
    expect(fitted.value.messages[0].body).toBe("short");
    expect(fitted.value.messages[1].html.length).toBe(20_000);
  });

  it("halves a long list when no text is long", () => {
    const rows = Array.from({ length: 4000 }, (_, index) => ({
      id: `row-${index}`,
      title: "A short title that repeats for every row of the list",
      detail: "More short words to fill the row up a little more.",
    }));
    const fitted = fitToLimit({ rows });
    expect(JSON.stringify(fitted.value).length).toBeLessThanOrEqual(
      MAX_ANSWER_CHARS,
    );
    expect(fitted.value.rows.length).toBeLessThan(4000);
    expect(fitted.value.rows[0].id).toBe("row-0");
  });

  it("counts what the caller measures, so data and text fit together", () => {
    const answer = { body: "x".repeat(80_000) };
    const fitted = fitToLimit(
      answer,
      MAX_ANSWER_CHARS,
      (value) => JSON.stringify(value).length * 2,
    );
    expect(JSON.stringify(fitted.value).length * 2).toBeLessThanOrEqual(
      MAX_ANSWER_CHARS,
    );
  });
});
