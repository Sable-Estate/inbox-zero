export const SENT_FILE_LINK_PATH_PREFIX = "/f/";

const SHARE_ID_PATTERN = /^[A-Za-z0-9_-]{1,100}$/;
const TOKEN_PATTERN = /^([A-Za-z0-9_-]{1,100})\.([A-Za-z0-9_-]{16})$/;
const FILE_LINK_PATH_PATTERN = /^\/f\/([A-Za-z0-9_.-]{1,140})\/?$/;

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
 * The tokens of our own /f/ addresses in an email's HTML. Only links on our
 * own origin count; the same token twice is returned once.
 */
export function findSentFileLinkTokens({
  html,
  appOrigin,
}: {
  html: string;
  appOrigin: string;
}) {
  const tokens = new Set<string>();
  if (!html) return [];
  for (const match of html.matchAll(/\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)) {
    const href = (match[1] ?? match[2] ?? "").replace(/&amp;/g, "&");
    try {
      const url = new URL(href);
      if (url.origin !== appOrigin) continue;
      const token = FILE_LINK_PATH_PATTERN.exec(url.pathname)?.[1];
      if (token && splitSentFileLinkToken(token)) tokens.add(token);
    } catch {
      // Not an absolute address; it cannot be ours.
    }
  }
  return [...tokens];
}
