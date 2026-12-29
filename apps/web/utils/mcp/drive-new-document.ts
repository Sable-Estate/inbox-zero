import { BLANK_TEMPLATES_BASE64 } from "@/utils/collabora/blank-templates";
import { getCollaboraConfig } from "@/utils/collabora/config";
import { resolveDriveSpace, type Base } from "@/utils/mcp/drive-folders";
import { uploadToPds } from "@/utils/mcp/pds";

export type NewDocumentKind = "document" | "spreadsheet" | "presentation";

const KINDS = {
  document: {
    name: "Untitled document.docx",
    template: "docx",
    mimeType:
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  },
  spreadsheet: {
    name: "Untitled spreadsheet.xlsx",
    template: "xlsx",
    mimeType:
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  },
  presentation: {
    name: "Untitled presentation.pptx",
    template: "pptx",
    mimeType:
      "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  },
} as const;

/** Puts an empty Word, Excel or PowerPoint file in the open folder. */
export async function createBlankDriveDocument({
  kind,
  parentFolderId,
  spaceId,
  logger,
  ...rest
}: Base & {
  kind: NewDocumentKind;
  parentFolderId?: string;
  spaceId?: string;
}) {
  if (!getCollaboraConfig())
    throw new Error("The document editor is not set up.");
  const space = await resolveDriveSpace({ ...rest, spaceId });
  const spec = KINDS[kind];
  const saved = await uploadToPds({
    config: { ...space.driveConfig, driveId: space.driveId },
    name: spec.name,
    content: Buffer.from(BLANK_TEMPLATES_BASE64[spec.template], "base64"),
    mimeType: spec.mimeType,
    parentFileId:
      parentFolderId && parentFolderId !== "root" ? parentFolderId : undefined,
    personKey: `${rest.userId}:new-document:${Date.now()}`,
    fetchFn: space.fetchFn,
    logger,
  });
  logger.info("Made a blank drive document", { kind });
  return { fileId: saved.fileId, name: saved.name };
}
