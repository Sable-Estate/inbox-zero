import { describe, expect, it } from "vitest";
import { classifyImapError } from "@/utils/imap/errors";

const login = (response: string, serverResponseCode?: string) => ({
  authenticationFailed: true,
  response,
  serverResponseCode,
});

describe("classifyImapError at sign-in", () => {
  it("treats a plain NO as a refused password", () => {
    expect(
      classifyImapError(login("a1 NO Invalid credentials"), "imap").kind,
    ).toBe("password_refused");
  });

  it("treats BAD as a server fault", () => {
    expect(classifyImapError(login("a1 BAD Command error"), "imap").kind).toBe(
      "server_not_reached",
    );
  });

  it.each([
    ["UNAVAILABLE", "throttled"],
    ["SERVERBUG", "server_not_reached"],
    ["LIMIT", "throttled"],
    ["INUSE", "throttled"],
  ])("answers a NO with [%s] as %s", (code, kind) => {
    expect(classifyImapError(login("a1 NO Try again", code), "imap").kind).toBe(
      kind,
    );
  });
});

describe("classifyImapError without a tagged answer", () => {
  it("does not call it a refused password", () => {
    expect(
      classifyImapError(
        { authenticationFailed: true, response: "BAD User is authenticated" },
        "imap",
      ).kind,
    ).toBe("server_not_reached");
    expect(classifyImapError({ authenticationFailed: true }, "imap").kind).toBe(
      "server_not_reached",
    );
  });
});
