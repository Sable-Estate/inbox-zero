import { notFound } from "next/navigation";
import { env } from "@/env";
import { auth } from "@/utils/auth";
import { checkUserOwnsEmailAccount } from "@/utils/email-account";
import {
  collaboraOrigin,
  fileExtension,
  getCollaboraConfig,
  isEditableFileName,
} from "@/utils/collabora/config";
import { getCollaboraDiscovery } from "@/utils/collabora/discovery";
import {
  createWopiToken,
  WOPI_TOKEN_LIFETIME_MS,
  wopiFileRef,
} from "@/utils/collabora/token";
import { resolveDriveSpace } from "@/utils/mcp/drive-folders";
import { getDriveFileMetadata } from "@/utils/mcp/drive-read";
import { EditorFrame } from "./EditorFrame";

export default async function EditDocumentPage(props: {
  params: Promise<{ emailAccountId: string; fileId: string }>;
  searchParams: Promise<{ space?: string }>;
}) {
  const { emailAccountId, fileId } = await props.params;
  const { space: requestedSpace } = await props.searchParams;
  const config = getCollaboraConfig();
  if (!config) notFound();

  await checkUserOwnsEmailAccount({ emailAccountId });
  const session = await auth();
  const userId = session?.user.id;
  if (!userId || !session) notFound();

  const loaded = await loadFile({
    userId,
    emailAccountId,
    fileId,
    spaceId: requestedSpace,
  });
  if (!loaded || !isEditableFileName(loaded.meta.name)) notFound();
  const { meta, space, spaceId } = loaded;

  // A drive space has no read-only role: whoever may open a space may change its files.
  const canWrite = true;
  const ext = fileExtension(meta.name);
  const discovery = await getCollaboraDiscovery(config).catch(() => null);
  const editorUrl =
    discovery?.actionUrl(ext, canWrite ? "edit" : "view") ??
    discovery?.actionUrl(ext, "edit");
  if (!editorUrl) notFound();

  const now = Date.now();
  const accessToken = createWopiToken(
    {
      userId,
      sessionId: session.session.id,
      emailAccountId,
      spaceId,
      driveId: space.driveId,
      fileId,
      write: canWrite,
    },
    { now },
  );
  const wopiSource = `${new URL(env.NEXT_PUBLIC_BASE_URL).origin}/api/wopi/files/${wopiFileRef(space.driveId, fileId)}`;
  const joiner =
    editorUrl.endsWith("?") || editorUrl.endsWith("&")
      ? ""
      : editorUrl.includes("?")
        ? "&"
        : "?";
  const drive = `/${emailAccountId}/storage/raven-drive`;
  const folder =
    meta.parentId && meta.parentId !== "root"
      ? `&folder=${encodeURIComponent(meta.parentId)}`
      : "";
  const spaceQuery = `space=${encodeURIComponent(space.driveId)}`;

  return (
    <EditorFrame
      fileName={meta.name}
      actionUrl={`${editorUrl}${joiner}WOPISrc=${encodeURIComponent(wopiSource)}`}
      accessToken={accessToken}
      accessTokenExpiresAt={now + WOPI_TOKEN_LIFETIME_MS}
      editorOrigin={collaboraOrigin(config)}
      backHref={`${drive}?${spaceQuery}${folder}`}
      shareHref={`${drive}?${spaceQuery}${folder}&file=${encodeURIComponent(fileId)}`}
      canWrite={canWrite}
    />
  );
}

async function loadFile({
  userId,
  emailAccountId,
  fileId,
  spaceId,
}: {
  userId: string;
  emailAccountId: string;
  fileId: string;
  spaceId?: string;
}) {
  try {
    const space = await resolveDriveSpace({ userId, emailAccountId, spaceId });
    const meta = await getDriveFileMetadata({
      userId,
      emailAccountId,
      itemId: fileId,
      spaceId,
    });
    if (meta.kind === "folder") return null;
    return {
      meta,
      space,
      spaceId: space.spaceKind === "team" ? space.driveId : undefined,
    };
  } catch {
    return null;
  }
}
