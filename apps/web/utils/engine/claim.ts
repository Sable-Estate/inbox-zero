import { createHmac } from "node:crypto";

const CLAIM_TTL_SECONDS = 5 * 60;

export type EngineClaimSubject = {
  personId: string;
  orgId: string;
  groups?: string[];
};

// Made on the server for one person; the engine scopes every read to it.
export function createEngineClaim({
  subject,
  key,
  now = new Date(),
}: {
  subject: EngineClaimSubject;
  key: string;
  now?: Date;
}) {
  const iat = Math.floor(now.getTime() / 1000);
  const header = encode({ alg: "HS256", typ: "JWT" });
  const payload = encode({
    sub: subject.personId,
    org: subject.orgId,
    groups: subject.groups ?? [],
    iat,
    exp: iat + CLAIM_TTL_SECONDS,
  });
  const signature = createHmac("sha256", key)
    .update(`${header}.${payload}`)
    .digest("base64url");
  return `${header}.${payload}.${signature}`;
}

function encode(value: unknown) {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}
