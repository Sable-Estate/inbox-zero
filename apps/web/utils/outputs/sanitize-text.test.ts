import { describe, expect, it } from "vitest";
import { stripAssistantMarkup } from "./sanitize-text";

describe("stripAssistantMarkup", () => {
  it("leaves plain text unchanged", () => {
    expect(stripAssistantMarkup("Here is your answer.")).toBe(
      "Here is your answer.",
    );
  });

  it("removes an <email> card, leaving no trace of the tag", () => {
    const text =
      'I found the invoice.\n<email threadid="t1"></email>\nLet me know if you need anything else.';
    const result = stripAssistantMarkup(text);
    expect(result).not.toContain("<email");
    expect(result).toContain("I found the invoice.");
    expect(result).toContain("Let me know if you need anything else.");
  });

  it("removes an <email-detail> card", () => {
    const text =
      'See <email-detail id="t2"></email-detail> for the full thread.';
    const result = stripAssistantMarkup(text);
    expect(result).not.toContain("<email-detail");
    expect(result).toContain("for the full thread.");
  });

  it("removes a self-closing <rule-suggestion>", () => {
    const text =
      'I suggest this rule:\n<rule-suggestion name="Archive newsletters" when="from a newsletter" do="archive" />\nWant me to create it?';
    const result = stripAssistantMarkup(text);
    expect(result).not.toContain("<rule-suggestion");
    expect(result).not.toContain("Archive newsletters");
    expect(result).toContain("I suggest this rule:");
    expect(result).toContain("Want me to create it?");
  });

  it("removes the <rule-suggestions> and <emails> wrapper tags", () => {
    const text =
      '<rule-suggestions><rule-suggestion name="x" when="y" do="archive" /></rule-suggestions>Done.';
    const result = stripAssistantMarkup(text);
    expect(result).not.toContain("<rule-suggestions");
    expect(result).not.toContain("<rule-suggestion");
    expect(result).toContain("Done.");
  });

  it.each([
    [
      "a > inside a quoted attribute",
      '<rule-suggestion name="Big" when="amount > $100" do="archive" />',
    ],
    [
      "an email-detail card followed by an email card",
      '<email-detail threadid="t1"></email-detail>\n<email threadid="t2"></email>',
    ],
    [
      "a self-closing email card followed by one with a closing tag",
      '<email threadid="t1" />\n<email threadid="t2"></email>',
    ],
    [
      "a rule suggestion with a closing tag",
      '<rule-suggestion name="x" when="y" do="archive"></rule-suggestion>',
    ],
    [
      "an entity-escaped card",
      "&lt;email threadid=&quot;t1&quot;&gt;&lt;/email&gt;",
    ],
    ["a backslash-escaped card", '\\<email threadid="t1">\\</email>'],
    ["a card with smart quotes", "<email threadid=“t1”></email>"],
  ])("leaves nothing of %s", (_name, markup) => {
    expect(stripAssistantMarkup(markup)).toBe("");
    expect(stripAssistantMarkup(`Before ${markup} after`)).toMatch(
      /^Before\s+after$/,
    );
  });

  it("keeps text that only looks like a tag", () => {
    const text = "Use List<String> or <emailer>, if a < b and c > d.";
    expect(stripAssistantMarkup(text)).toBe(text);
  });
});
