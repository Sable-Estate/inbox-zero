import { describe, expect, it } from "vitest";
import {
  findSentFileLinkTokens,
  isWrappableShareId,
  providerShareUrl,
  splitSentFileLinkToken,
} from "./sent-file-link";

const token = "share_Id-1.0123456789abcdef01234567";
const origin = "https://app.example.com";

describe("sent file link addresses", () => {
  it("splits a token into the share id and the signature", () => {
    expect(splitSentFileLinkToken(token)).toEqual({
      shareId: "share_Id-1",
      mac: "0123456789abcdef01234567",
    });
    expect(splitSentFileLinkToken("no-signature")).toBeNull();
    expect(splitSentFileLinkToken("a/b.0123456789abcdef01234567")).toBeNull();
  });

  it("wraps only share ids that fit in a path unchanged", () => {
    expect(isWrappableShareId("abc_DEF-123")).toBe(true);
    expect(isWrappableShareId("a/b")).toBe(false);
    expect(isWrappableShareId("a?b")).toBe(false);
    expect(isWrappableShareId("")).toBe(false);
  });

  it("builds the provider address from the fixed base and the id", () => {
    expect(
      providerShareUrl({
        shareBaseUrl: "https://drive.example.com/s",
        shareId: "x1",
      }),
    ).toBe("https://drive.example.com/s/x1");
    expect(
      providerShareUrl({
        shareBaseUrl: "https://drive.example.com/s/",
        shareId: "x1",
      }),
    ).toBe("https://drive.example.com/s/x1");
  });

  it("finds our own addresses in the HTML, once each", () => {
    const html = `<p><a href="${origin}/f/${token}">file</a> <a href='${origin}/f/${token}'>again</a>
      <a href="https://other.example.com/f/${token}">foreign</a>
      <a href="${origin}/f/not-a-token">bad</a>
      <a href="/f/${token}">relative</a>
      <img src="${origin}/f/${token}"></p>`;
    expect(findSentFileLinkTokens({ html, appOrigin: origin })).toEqual([
      token,
    ]);
  });
});
