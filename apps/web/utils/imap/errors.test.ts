import { describe, expect, it } from "vitest";
import {
  classifyImapError,
  errorCode,
  folderLogId,
  ImapBodyMissingError,
  ImapConnectionError,
  ImapReadRefusedError,
} from "@/utils/imap/errors";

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

describe("what a warning logs of an error", () => {
  it("is our own kind, or a short code, never the server's text", () => {
    expect(errorCode(new ImapConnectionError("throttled", "imap"))).toBe(
      "throttled",
    );
    expect(errorCode(new ImapBodyMissingError())).toBe("body_missing");
    expect(errorCode(new ImapReadRefusedError())).toBe("read_refused");
    expect(
      errorCode(
        Object.assign(new Error("NO Folder Private/Ann does not exist"), {
          serverResponseCode: "NONEXISTENT",
          responseStatus: "NO",
        }),
      ),
    ).toBe("NONEXISTENT");
    expect(
      errorCode({ code: "Folder Private/Ann is gone", responseStatus: "NO" }),
    ).toBe("NO");
    expect(errorCode(new Error("Private/Ann"))).toBe("unknown");
  });

  it("names a folder by a short id that is not its name", () => {
    expect(folderLogId("Private/Ann")).toMatch(/^[0-9a-f]{12}$/);
    expect(folderLogId("Private/Ann")).toBe(folderLogId("Private/Ann"));
    expect(folderLogId("Private/Ann")).not.toBe(folderLogId("Private/Bo"));
  });
});
