import { NextResponse, type NextRequest } from "next/server";
import { env } from "@/env";
import prisma from "@/utils/prisma";
import { getCollaboraConfig } from "@/utils/collabora/config";
import { getCollaboraDiscovery } from "@/utils/collabora/discovery";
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

  let proofKey: Awaited<ReturnType<typeof getCollaboraDiscovery>>["proofKey"];
  try {
    proofKey = (await getCollaboraDiscovery(config)).proofKey;
  } catch {
    return refuse(503);
  }
  if (
    proofKey &&
    !verifyWopiProof({
      url: requestAddress(request),
      accessToken,
      timestamp: request.headers.get("x-wopi-timestamp") ?? undefined,
      proof: request.headers.get("x-wopi-proof") ?? undefined,
      proofOld: request.headers.get("x-wopi-proofold") ?? undefined,
      key: proofKey,
    })
  )
    return refuse(401);

  const sessions = await prisma.session.count({
    where: { userId: claims.userId, expires: { gt: new Date() } },
  });
  if (sessions === 0) return refuse(401);

  let space: Space;
  try {
    await assertRavenDriveEnabled(claims.userId);
    space = await resolveDriveSpace({
      userId: claims.userId,
      emailAccountId: claims.emailAccountId,
      spaceId: claims.spaceId,
    });
  } catch {
    return refuse(401);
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
