export const SENT_FILE_LINK_PATH_PREFIX = "/f/";

const SHARE_ID_PATTERN = /^[A-Za-z0-9_-]{1,100}$/;
// The signature is hex so no mail app cuts it where a link ends.
const TOKEN_PATTERN = /^([A-Za-z0-9_-]{1,100})\.([0-9a-f]{24})$/;

// Only share ids that can stand in a path unchanged are wrapped; anything else
// keeps the provider's own link.
export function isWrappableShareId(shareId: string) {
  return SHARE_ID_PATTERN.test(shareId);
}

export function sentFileLinkPath(token: string) {
  return `${SENT_FILE_LINK_PATH_PREFIX}${token}`;
}

export function splitSentFileLinkToken(token: string) {
  const match = TOKEN_PATTERN.exec(token);
  return match ? { shareId: match[1], mac: match[2] } : null;
}

/** The provider's address for a share: always the fixed base plus the id. */
export function providerShareUrl({
  shareBaseUrl,
  shareId,
}: {
  shareBaseUrl: string;
  shareId: string;
}) {
  const base = shareBaseUrl.endsWith("/") ? shareBaseUrl : `${shareBaseUrl}/`;
  return `${base}${shareId}`;
}

/**
 * The tokens of our own /f/ addresses in an email's HTML, whether they sit in a
 * link or were written as plain text. Only our own origin counts; the same
 * token twice is returned once.
 */
export function findSentFileLinkTokens({
  html,
  appOrigin,
}: {
  html: string;
  appOrigin: string;
}) {
  if (!html) return [];
  const origin = appOrigin.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(
    `${origin}/f/([A-Za-z0-9_-]{1,100}\\.[0-9a-f]{24})(?![A-Za-z0-9_-])`,
    "g",
  );
  const tokens = new Set<string>();
  for (const match of html.matchAll(pattern)) tokens.add(match[1]);
  return [...tokens];
}
