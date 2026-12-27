import { createPublicKey, createVerify } from "node:crypto";
import type { ProofKey } from "./discovery";

const MAX_AGE_MS = 20 * 60 * 1000;
const EPOCH_TICKS = BigInt("621355968000000000");

/**
 * Checks the editor's proof signature of a request (the WOPI proof): the
 * signed text is the access token, the full request address in capitals and
 * the editor's timestamp. The previous key also counts, for a key change.
 */
export function verifyWopiProof({
  url,
  accessToken,
  timestamp,
  proof,
  proofOld,
  key,
  now = Date.now(),
}: {
  url: string;
  accessToken: string;
  timestamp: string | undefined;
  proof: string | undefined;
  proofOld?: string;
  key: ProofKey;
  now?: number;
}) {
  if (!proof || !timestamp || !/^\d+$/.test(timestamp)) return false;
  const ticks = BigInt(timestamp);
  const sentAt = Number((ticks - EPOCH_TICKS) / BigInt(10_000));
  if (Math.abs(now - sentAt) > MAX_AGE_MS) return false;

  const signed = signedText(accessToken, url, ticks);
  const current = publicKey(key.current);
  if (current && check(current, signed, proof)) return true;
  if (current && proofOld && check(current, signed, proofOld)) return true;
  const old = key.old ? publicKey(key.old) : null;
  return Boolean(old && check(old, signed, proof));
}

function signedText(accessToken: string, url: string, ticks: bigint) {
  const token = Buffer.from(accessToken, "utf8");
  const address = Buffer.from(url.toUpperCase(), "utf8");
  const tokenLength = Buffer.alloc(4);
  const addressLength = Buffer.alloc(4);
  const timeLength = Buffer.alloc(4);
  const time = Buffer.alloc(8);
  timeLength.writeUInt32BE(8);
  tokenLength.writeUInt32BE(token.length);
  addressLength.writeUInt32BE(address.length);
  time.writeBigUInt64BE(ticks);
  return Buffer.concat([
    tokenLength,
    token,
    addressLength,
    address,
    timeLength,
    time,
  ]);
}

function publicKey(part: { modulus: string; exponent: string }) {
  try {
    return createPublicKey({
      key: {
        kty: "RSA",
        n: Buffer.from(part.modulus, "base64").toString("base64url"),
        e: Buffer.from(part.exponent, "base64").toString("base64url"),
      },
      format: "jwk",
    });
  } catch {
    return null;
  }
}

function check(
  key: ReturnType<typeof createPublicKey>,
  signed: Buffer,
  signature: string,
) {
  try {
    const verifier = createVerify("RSA-SHA256");
    verifier.update(signed);
    return verifier.verify(key, Buffer.from(signature, "base64"));
  } catch {
    return false;
  }
}
