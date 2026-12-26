import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose";
import { env } from "@/env";

export const OUTLOOK_ADDIN_SCOPE = "access_as_user";

const MULTI_TENANT_IDS = new Set(["common", "organizations", "consumers"]);

let microsoftKeys: JWTVerifyGetKey | undefined;

/**
 * Checks the Office sign-in token the add-in sends. Returns the Entra object id
 * of the person, the same key the sign-in stores, or null for anything else.
 */
export async function verifyOutlookAddInToken(
  token: string,
  keys: JWTVerifyGetKey = getMicrosoftKeys(),
): Promise<{ oid: string } | null> {
  const clientId = env.MICROSOFT_ADDIN_CLIENT_ID;
  if (!clientId || !token) return null;
  try {
    const { payload } = await jwtVerify(token, keys, {
      algorithms: ["RS256"],
      audience: [
        clientId,
        `api://${new URL(env.NEXT_PUBLIC_BASE_URL).host}/${clientId}`,
      ],
      clockTolerance: 30,
    });

    const { tid, oid, scp, iss } = payload;
    if (typeof tid !== "string" || typeof oid !== "string" || !oid) return null;
    if (
      iss !== `https://login.microsoftonline.com/${tid}/v2.0` &&
      iss !== `https://sts.windows.net/${tid}/`
    ) {
      return null;
    }
    const tenant = env.MICROSOFT_TENANT_ID;
    if (
      !MULTI_TENANT_IDS.has(tenant) &&
      tid.toLowerCase() !== tenant.toLowerCase()
    ) {
      return null;
    }
    if (
      typeof scp !== "string" ||
      !scp.split(" ").includes(OUTLOOK_ADDIN_SCOPE)
    ) {
      return null;
    }
    return { oid };
  } catch {
    return null;
  }
}

function getMicrosoftKeys() {
  microsoftKeys ??= createRemoteJWKSet(
    new URL("https://login.microsoftonline.com/common/discovery/v2.0/keys"),
  );
  return microsoftKeys;
}
