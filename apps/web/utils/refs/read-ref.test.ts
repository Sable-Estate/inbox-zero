import { describe, expect, it } from "vitest";
import { readRefId } from "./read-ref";

describe("readRefId", () => {
  it("reads any letter case", () => {
    expect(readRefId("00k7q2x")).toBe("00K7Q2X");
    expect(readRefId("00K7Q2X")).toBe("00K7Q2X");
  });

  it("reads O as 0 and I or L as 1", () => {
    expect(readRefId("O0K7Q2X")).toBe("00K7Q2X");
    expect(readRefId("1IK7Q2X")).toBe("11K7Q2X");
    expect(readRefId("1LK7Q2X")).toBe("11K7Q2X");
    expect(readRefId("o0k7q2x")).toBe("00K7Q2X");
  });

  it("trims surrounding whitespace", () => {
    expect(readRefId(" 00K7Q2X ")).toBe("00K7Q2X");
  });

  it("refuses U, other characters and the wrong length", () => {
    expect(readRefId("00K7Q2U")).toBeNull();
    expect(readRefId("00K7Q2")).toBeNull();
    expect(readRefId("00K7Q2XX")).toBeNull();
    expect(readRefId("00K7Q2!")).toBeNull();
    expect(readRefId("")).toBeNull();
    expect(readRefId("hello world")).toBeNull();
  });
});
