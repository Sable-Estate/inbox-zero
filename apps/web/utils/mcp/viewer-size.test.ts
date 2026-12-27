import { describe, expect, it } from "vitest";
import { fitToLimit, MAX_ANSWER_CHARS } from "./viewer-size";

describe("fitToLimit", () => {
  it("leaves an answer that fits as it is", () => {
    const answer = { messages: [{ html: "<p>Hi</p>", body: "Hi" }] };
    expect(fitToLimit(answer)).toBe(answer);
  });

  it("cuts the longest text until the answer is under the limit", () => {
    const answer = {
      threadId: "t",
      messages: [
        { id: "m1", html: "a".repeat(300_000), body: "short" },
        { id: "m2", html: "b".repeat(20_000), body: "other" },
      ],
    };
    const fitted = fitToLimit(answer);
    expect(JSON.stringify(fitted).length).toBeLessThanOrEqual(MAX_ANSWER_CHARS);
    expect(fitted.messages[0].body).toBe("short");
    expect(fitted.messages[1].html.length).toBe(20_000);
  });
});
