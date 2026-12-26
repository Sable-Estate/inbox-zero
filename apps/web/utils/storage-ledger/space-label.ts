/** The drive's name, with the team space or Shared Drive beside it. */
export function sourceWithSpace(file: {
  sourceLabel: string;
  spaceName: string | null;
}): string {
  return file.spaceName
    ? `${file.sourceLabel} · ${file.spaceName}`
    : file.sourceLabel;
}
