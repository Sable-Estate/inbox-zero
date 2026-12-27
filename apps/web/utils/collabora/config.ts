import { env } from "@/env";

const EDITABLE_EXTENSIONS = new Set([
  "docx",
  "xlsx",
  "pptx",
  "odt",
  "ods",
  "odp",
  "doc",
  "xls",
  "ppt",
  "rtf",
  "csv",
]);

export type CollaboraConfig = {
  /** The address the browser uses. */
  publicUrl: string;
  /** The address our server uses to reach the editor. */
  internalUrl: string;
};

export function getCollaboraConfig(
  source: { COLLABORA_URL?: string; COLLABORA_INTERNAL_URL?: string } = env,
): CollaboraConfig | null {
  const publicUrl = normalizeBase(source.COLLABORA_URL);
  if (!publicUrl) return null;
  return {
    publicUrl,
    internalUrl: normalizeBase(source.COLLABORA_INTERNAL_URL) ?? publicUrl,
  };
}

export function collaboraOrigin(config: CollaboraConfig) {
  return new URL(config.publicUrl).origin;
}

/** The addresses a page may embed for the editor: exactly its own address, and local pages in development. */
export function collaboraFrameSources(
  config: CollaboraConfig | null,
  isDevelopment: boolean,
) {
  if (!config) return [];
  return [
    collaboraOrigin(config),
    ...(isDevelopment ? ["http://localhost:*"] : []),
  ];
}

export function fileExtension(name: string) {
  const dot = name.lastIndexOf(".");
  return dot < 0 ? "" : name.slice(dot + 1).toLowerCase();
}

export function isEditableFileName(name: string) {
  return EDITABLE_EXTENSIONS.has(fileExtension(name));
}

function normalizeBase(value: string | undefined) {
  const trimmed = value?.trim().replace(/\/+$/, "");
  if (!trimmed) return null;
  const url = new URL(trimmed);
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  return trimmed;
}
