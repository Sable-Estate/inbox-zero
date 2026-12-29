import { describe, expect, it } from "vitest";
import { normalizeLinkedinUrl } from "./linkedin";

describe("normalizeLinkedinUrl", () => {
  it.each([
    [
      "https://www.linkedin.com/in/Made-Up-Person",
      "https://www.linkedin.com/in/made-up-person",
    ],
    [
      "https://de.linkedin.com/in/made-up/?trk=abc#x",
      "https://www.linkedin.com/in/made-up",
    ],
    [
      "http://uk.linkedin.com/in/made-up/details/experience",
      "https://www.linkedin.com/in/made-up",
    ],
    ["linkedin.com/in/made-up", "https://www.linkedin.com/in/made-up"],
    [
      "https://www.linkedin.com/in/m%C3%A9ade",
      "https://www.linkedin.com/in/m%c3%a9ade",
    ],
    [
      "https://www.linkedin.com/in/méade",
      "https://www.linkedin.com/in/m%c3%a9ade",
    ],
  ])("%s", (input, expected) => {
    expect(normalizeLinkedinUrl(input)).toBe(expected);
  });

  it.each([
    "https://www.linkedin.com/company/made-up-co",
    "https://www.linkedin.com/in/",
    "https://evil.example/in/made-up",
    "https://linkedin.com.evil.example/in/made-up",
    "https://www.linkedin.com.evil.example/in/made-up",
    "ftp://www.linkedin.com/in/made-up",
    "https://www.linkedin.com/pub/made-up/1/2/3",
    `https://www.linkedin.com/in/${"a".repeat(201)}`,
    "",
    null,
  ])("leaves out %s", (input) => {
    expect(normalizeLinkedinUrl(input)).toBeNull();
  });
});
