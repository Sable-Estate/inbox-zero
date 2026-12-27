import { createSign, generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { verifyWopiProof } from "./proof";

function makeKey() {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
  });
  const jwk = publicKey.export({ format: "jwk" });
  return {
    privateKey,
    published: {
      modulus: Buffer.from(jwk.n!, "base64url").toString("base64"),
      exponent: Buffer.from(jwk.e!, "base64url").toString("base64"),
    },
  };
}

function sign(
  privateKey: ReturnType<typeof makeKey>["privateKey"],
  url: string,
  token: string,
  ticks: bigint,
) {
  const t = Buffer.from(token, "utf8");
  const u = Buffer.from(url.toUpperCase(), "utf8");
  const head = Buffer.alloc(4);
  const mid = Buffer.alloc(4);
  const tailLength = Buffer.alloc(4);
  const tail = Buffer.alloc(8);
  tailLength.writeUInt32BE(8);
  head.writeUInt32BE(t.length);
  mid.writeUInt32BE(u.length);
  tail.writeBigUInt64BE(ticks);
  const signer = createSign("RSA-SHA256");
  signer.update(Buffer.concat([head, t, mid, u, tailLength, tail]));
  return signer.sign(privateKey).toString("base64");
}

const now = Date.UTC(2026, 11, 27, 12, 0, 0);
const ticks = BigInt(now) * BigInt(10_000) + BigInt("621355968000000000");
const url = "https://app.example.test/api/wopi/files/abc?access_token=tok";

describe("verifyWopiProof", () => {
  it("accepts a good signature", () => {
    const key = makeKey();
    const proof = sign(key.privateKey, url, "tok", ticks);
    expect(
      verifyWopiProof({
        url,
        accessToken: "tok",
        timestamp: ticks.toString(),
        proof,
        key: { current: key.published },
        now,
      }),
    ).toBe(true);
  });

  it("accepts the old key during a key change", () => {
    const oldKey = makeKey();
    const current = makeKey();
    const proof = sign(oldKey.privateKey, url, "tok", ticks);
    expect(
      verifyWopiProof({
        url,
        accessToken: "tok",
        timestamp: ticks.toString(),
        proof:
          sign(current.privateKey, url, "tok", ticks) === proof ? "" : proof,
        key: { current: current.published, old: oldKey.published },
        now,
      }),
    ).toBe(true);
  });

  it("refuses a missing, wrong or stale signature", () => {
    const key = makeKey();
    const other = makeKey();
    const base = {
      url,
      accessToken: "tok",
      timestamp: ticks.toString(),
      key: { current: key.published },
      now,
    };
    expect(verifyWopiProof({ ...base, proof: undefined })).toBe(false);
    expect(
      verifyWopiProof({
        ...base,
        proof: sign(other.privateKey, url, "tok", ticks),
      }),
    ).toBe(false);
    expect(
      verifyWopiProof({
        ...base,
        proof: sign(key.privateKey, `${url}x`, "tok", ticks),
      }),
    ).toBe(false);
    expect(
      verifyWopiProof({
        ...base,
        proof: sign(key.privateKey, url, "tok", ticks),
        now: now + 21 * 60_000,
      }),
    ).toBe(false);
  });
});
