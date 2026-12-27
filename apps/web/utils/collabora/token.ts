import { createHmac } from "node:crypto";
import { env } from "@/env";
import { secureCompare } from "@/utils/crypto-compare";

const PURPOSE = "collabora-wopi:v1";
export const WOPI_TOKEN_LIFETIME_MS = 10 * 60 * 60 * 1000;

export type WopiClaims = {
  userId: string;
  /** The sign-in the token was made in; ending it ends the token. */
  sessionId: string;
  emailAccountId: string;
  /** Set when the file is in a team space. */
  spaceId?: string;
  driveId: string;
  fileId: string;
  write: boolean;
};

type Options = { secret?: string; now?: number };

/** One person, one file, one mailbox. Opens nothing else. */
export function createWopiToken(
  claims: WopiClaims,
  { secret = defaultSecret(), now = Date.now() }: Options = {},
) {
  const payload = Buffer.from(
    JSON.stringify({
      p: PURPOSE,
      u: claims.userId,
      i: claims.sessionId,
      a: claims.emailAccountId,
      ...(claims.spaceId ? { s: claims.spaceId } : {}),
      d: claims.driveId,
      f: claims.fileId,
      w: claims.write ? 1 : 0,
      exp: now + WOPI_TOKEN_LIFETIME_MS,
    }),
  ).toString("base64url");
  return `${payload}.${sign(secret, payload)}`;
}

export function verifyWopiToken(
  token: string,
  { secret = defaultSecret(), now = Date.now() }: Options = {},
): WopiClaims | null {
  const [payload, mac, extra] = token.split(".");
  if (!payload || !mac || extra !== undefined) return null;
  if (!secureCompare(mac, sign(secret, payload))) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, "base64url").toString());
    if (data.p !== PURPOSE || typeof data.exp !== "number" || data.exp < now)
      return null;
    if (
      typeof data.u !== "string" ||
      typeof data.i !== "string" ||
      typeof data.a !== "string" ||
      typeof data.d !== "string" ||
      typeof data.f !== "string"
    )
      return null;
    return {
      userId: data.u,
      sessionId: data.i,
      emailAccountId: data.a,
      spaceId: typeof data.s === "string" ? data.s : undefined,
      driveId: data.d,
      fileId: data.f,
      write: data.w === 1,
    };
  } catch {
    return null;
  }
}

/** The same address part for the same file, whoever opens it. */
export function wopiFileRef(driveId: string, fileId: string) {
  return Buffer.from(`${driveId}\n${fileId}`).toString("base64url");
}

export function parseWopiFileRef(ref: string) {
  if (!/^[A-Za-z0-9_-]{1,400}$/.test(ref)) return null;
  const [driveId, fileId, extra] = Buffer.from(ref, "base64url")
    .toString()
    .split("\n");
  if (!driveId || !fileId || extra !== undefined) return null;
  return { driveId, fileId };
}

function sign(secret: string, payload: string) {
  return createHmac("sha256", secret)
    .update(`${PURPOSE}.${payload}`)
    .digest("base64url");
}

function defaultSecret() {
  return env.EMAIL_ENCRYPT_SECRET;
}
