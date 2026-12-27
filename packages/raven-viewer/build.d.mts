export const SIZE_LIMIT_BYTES: number;
export function buildViewerHtml(): Promise<string>;
export function writeMcpApp(
  directory: string,
): Promise<{ bytes: number; hash: string }>;
