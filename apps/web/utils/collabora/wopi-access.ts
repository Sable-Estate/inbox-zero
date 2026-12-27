import { NextResponse, type NextRequest } from "next/server";
import { env } from "@/env";
import prisma from "@/utils/prisma";
import {
  getCollaboraConfig,
  type CollaboraConfig,
} from "@/utils/collabora/config";
import {
  getCollaboraDiscovery,
  refreshCollaboraDiscovery,
} from "@/utils/collabora/discovery";
import type { ProofKey } from "@/utils/collabora/discovery";
import { verifyWopiProof } from "@/utils/collabora/proof";
import {
  parseWopiFileRef,
  verifyWopiToken,
  wopiFileRef,
  type WopiClaims,
} from "@/utils/collabora/token";
import { assertRavenDriveEnabled } from "@/utils/mcp/drive-access";
import { resolveDriveSpace } from "@/utils/mcp/drive-folders";

type Space = Awaited<ReturnType<typeof resolveDriveSpace>>;

export type WopiAccess = {
  claims: WopiClaims;
  space: Space;
  canWrite: boolean;
};

/**
 * Decides one editor call. Everything is asked again every time: the token,
 * the editor's proof signature, that the person still has a session, that the
 * drive still answers for them and (for a team space) that they are still on
 * the team. A person who was removed, signed out everywhere or unlinked loses
 * access from that moment.
 */
export async function authorizeWopi(
  request: NextRequest,
  ref: string,
  { write = false }: { write?: boolean } = {},
): Promise<WopiAccess | NextResponse> {
  const config = getCollaboraConfig();
  if (!config) return refuse(404);

  const accessToken = readAccessToken(request);
  const claims = accessToken ? verifyWopiToken(accessToken) : null;
  const parsed = parseWopiFileRef(ref);
  if (!accessToken || !claims || !parsed) return refuse(401);
  if (wopiFileRef(claims.driveId, claims.fileId) !== ref) return refuse(401);

  try {
    if (!(await proofIsValid(request, accessToken, config))) return refuse(401);
  } catch {
    return refuse(503);
  }

  try {
    const sessions = await prisma.session.count({
      where: {
        id: claims.sessionId,
        userId: claims.userId,
        expires: { gt: new Date() },
      },
    });
    if (sessions === 0) return refuse(401);
  } catch {
    return refuse(503);
  }

  let space: Space;
  try {
    await assertRavenDriveEnabled(claims.userId);
    space = await resolveDriveSpace({
      userId: claims.userId,
      emailAccountId: claims.emailAccountId,
      spaceId: claims.spaceId,
    });
  } catch (error) {
    return refuse(isTemporary(error) ? 503 : 401);
  }
  if (space.driveId !== claims.driveId) return refuse(401);

  const canWrite = claims.write;
  if (write && !canWrite) return refuse(403);
  return { claims, space, canWrite };
}

export function refuse(status: number, body: Record<string, unknown> = {}) {
  return NextResponse.json(body, {
    status,
    headers: { "Cache-Control": "private, no-store" },
  });
}

function readAccessToken(request: NextRequest) {
  const fromQuery = request.nextUrl.searchParams.get("access_token");
  if (fromQuery) return fromQuery;
  const bearer = request.headers.get("authorization");
  return bearer?.startsWith("Bearer ") ? bearer.slice(7) : null;
}

/** The address as the editor saw it, which the proof signature covers. */
function requestAddress(request: NextRequest) {
  const base = new URL(env.NEXT_PUBLIC_BASE_URL);
  return `${base.origin}${request.nextUrl.pathname}${request.nextUrl.search}`;
}

/**
 * Whether the editor's proof signature fits. A key we hold that does not fit,
 * or a signature when we hold no key, may mean the editor has a new key, so
 * the answer is asked for again (at most once a minute) before refusing.
 */
async function proofIsValid(
  request: NextRequest,
  accessToken: string,
  config: CollaboraConfig,
) {
  const signed = request.headers.has("x-wopi-proof");
  const fits = (proofKey: ProofKey | null) =>
    proofKey
      ? verifyWopiProof({
          url: requestAddress(request),
          accessToken,
          timestamp: request.headers.get("x-wopi-timestamp") ?? undefined,
          proof: request.headers.get("x-wopi-proof") ?? undefined,
          proofOld: request.headers.get("x-wopi-proofold") ?? undefined,
          key: proofKey,
        })
      : Boolean(config.allowUnsignedCalls);
  let { proofKey } = await getCollaboraDiscovery(config);
  if (fits(proofKey) && (proofKey || !signed)) return true;
  ({ proofKey } = await refreshCollaboraDiscovery(config));
  return fits(proofKey);
}

/** A drive or database that is only busy is not a lost right. */
function isTemporary(error: unknown) {
  if (!(error instanceof Error)) return false;
  const status = (error as { status?: number }).status;
  if (status === 429 || (typeof status === "number" && status >= 500))
    return true;
  return (
    error.name.startsWith("Prisma") ||
    error.name === "TypeError" ||
    error.name === "TimeoutError" ||
    error.name === "AbortError"
  );
}
