import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  createWopiToken,
  parseWopiFileRef,
  verifyWopiToken,
  wopiFileRef,
} from "./token";

const secret = "test-secret-test-secret-test-secret";
const claims = {
  userId: "user-1",
  sessionId: "session-1",
  emailAccountId: "account-1",
  driveId: "drive-1",
  fileId: "file-1",
  write: true,
};
const now = 1_800_000_000_000;

describe("wopi token", () => {
  it("round-trips the claims and lasts 10 hours", () => {
    const token = createWopiToken(claims, { secret, now });
    expect(
      verifyWopiToken(token, { secret, now: now + 9 * 3_600_000 }),
    ).toMatchObject(claims);
    expect(
      verifyWopiToken(token, { secret, now: now + 10 * 3_600_000 + 1 }),
    ).toBeNull();
  });

  it("refuses a changed token", () => {
    const token = createWopiToken(claims, { secret, now });
    const [payload, mac] = token.split(".");
    const changed = Buffer.from(
      JSON.stringify({
        ...JSON.parse(Buffer.from(payload, "base64url").toString()),
        w: false,
        f: "file-2",
      }),
    ).toString("base64url");
    expect(verifyWopiToken(`${changed}.${mac}`, { secret, now })).toBeNull();
    expect(
      verifyWopiToken(`${payload}.${mac.slice(0, -2)}xx`, { secret, now }),
    ).toBeNull();
    expect(verifyWopiToken("garbage", { secret, now })).toBeNull();
  });

  it("refuses a token signed with another secret", () => {
    const token = createWopiToken(claims, {
      secret: "other-secret-other-secret-other",
      now,
    });
    expect(verifyWopiToken(token, { secret, now })).toBeNull();
  });

  it("refuses a token made for another purpose", () => {
    const payload = Buffer.from(
      JSON.stringify({
        p: "something-else",
        i: "session-1",
        u: "user-1",
        a: "account-1",
        d: "drive-1",
        f: "file-1",
        w: 1,
        exp: now + 1000,
      }),
    ).toString("base64url");
    const mac = createHmac("sha256", secret)
      .update(`something-else.${payload}`)
      .digest("base64url");
    expect(verifyWopiToken(`${payload}.${mac}`, { secret, now })).toBeNull();
    const sameMac = createHmac("sha256", secret)
      .update(payload)
      .digest("base64url");
    expect(
      verifyWopiToken(`${payload}.${sameMac}`, { secret, now }),
    ).toBeNull();
  });

  it("gives the same file id to everybody", () => {
    expect(wopiFileRef("drive-1", "file-1")).toBe(
      wopiFileRef("drive-1", "file-1"),
    );
    expect(parseWopiFileRef(wopiFileRef("drive-1", "file-1"))).toEqual({
      driveId: "drive-1",
      fileId: "file-1",
    });
    expect(parseWopiFileRef("not valid!")).toBeNull();
  });
});
