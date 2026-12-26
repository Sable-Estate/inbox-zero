import { extractEmailAddress, splitRecipientList } from "@/utils/email";
export const SENT_MESSAGE_OPEN_PATH_PREFIX = "/t/";
export const SENT_MESSAGE_OPEN_TOKEN_LENGTH = 32;
export const SENT_MESSAGE_OPEN_TOKEN_PATTERN = /^[A-Za-z0-9_-]{32}$/;
export const SENT_MESSAGE_OPEN_THREAD_ID_LIMIT = 100;

export function isSentMessageOpenToken(token: string) {
  return SENT_MESSAGE_OPEN_TOKEN_PATTERN.test(token);
}

export function sentMessageOpenPath(token: string) {
  return `${SENT_MESSAGE_OPEN_PATH_PREFIX}${token}`;
}

export function isSentMessageOpenPixelUrl(url: string) {
  try {
    const parsed = new URL(url, "https://example.invalid");
    const match = parsed.pathname.match(/^\/t\/([A-Za-z0-9_-]{32})$/);
    return Boolean(match && isSentMessageOpenToken(match[1]));
  } catch {
    return false;
  }
}

export function appendSentMessageOpenPixel(html: string, pixelUrl: string) {
  const pixel = `<img src="${pixelUrl}" width="1" height="1" alt="" style="display:none!important;width:1px;height:1px;border:0;outline:none" />`;
  if (/<\/body>/i.test(html)) {
    return html.replace(/<\/body>/i, `${pixel}</body>`);
  }
  return `${html}${pixel}`;
}

export function stripSentMessageOpenPixels(html: string) {
  if (!html) return html;
  return html.replace(/<img\b[^>]*\/?>/gi, (tag) => {
    const src = getImgSrc(tag);
    if (!src) return tag;
    return isSentMessageOpenPixelUrl(src.replace(/&amp;/g, "&")) ? "" : tag;
  });
}

export function isSameOriginSentMessageOpenRequest({
  requestUrl,
  referer,
}: {
  requestUrl: string;
  referer: string | null;
}) {
  if (!referer) return false;
  try {
    return new URL(referer).origin === new URL(requestUrl).origin;
  } catch {
    return false;
  }
}

export function chunkSentMessageOpenThreadIds(
  threadIds: string[],
  limit = SENT_MESSAGE_OPEN_THREAD_ID_LIMIT,
) {
  const uniqueIds = [...new Set(threadIds.filter(Boolean))];
  const chunks: string[][] = [];
  for (let i = 0; i < uniqueIds.length; i += limit) {
    chunks.push(uniqueIds.slice(i, i + limit));
  }
  return chunks;
}

export function mergeSentMessageOpenResponses<
  T extends { opens: Record<string, unknown> },
>(responses: T[]): { opens: T["opens"] } {
  const opens = {} as T["opens"];
  for (const response of responses) {
    Object.assign(opens, response.opens);
  }
  return { opens };
}

function getImgSrc(tag: string) {
  const quoted = tag.match(/\bsrc\s*=\s*(["'])([^"']*)\1/i)?.[2];
  if (quoted !== undefined) return quoted;
  return tag.match(/\bsrc\s*=\s*([^\s>]+)/i)?.[1];
}

// Loads this close after the mail was handed over come from the receiving
// server's scanner, not from someone reading. Our choice, not a standard.
export const SENT_MESSAGE_OPEN_SCAN_WINDOW_MS = 5000;

export type SentMessageOpenLoadKind = "automatic" | "person";

/**
 * Sorts one load of the tracking picture. In doubt: automatic, because a false
 * "opened" is worse than a missing one.
 *
 * - HEAD: a probe, never a viewer.
 * - User agent exactly "Mozilla/5.0": the background fetch of Apple Mail
 *   Privacy Protection (observed in published tracking-pixel write-ups).
 * - No user agent: not a mail app showing a picture.
 * - Within the scan window after sending: security scanners.
 * - Everything else is a person, also Gmail's picture proxy
 *   ("... (via ggpht.com GoogleImageProxy)"), which loads when a person opens
 *   the mail, and Outlook after "download pictures" (a normal Office or browser
 *   user agent).
 */
export function classifySentMessageOpenLoad({
  method,
  userAgent,
  sentAt,
  loadedAt,
}: {
  method: string;
  userAgent: string | null;
  sentAt: Date;
  loadedAt: Date;
}): SentMessageOpenLoadKind {
  if (method.toUpperCase() === "HEAD") return "automatic";
  const agent = userAgent?.trim();
  if (!agent || agent === "Mozilla/5.0") return "automatic";
  const elapsed = loadedAt.getTime() - sentAt.getTime();
  if (elapsed <= SENT_MESSAGE_OPEN_SCAN_WINDOW_MS) return "automatic";
  return "person";
}

export function countSentMessageRecipients(
  headers: { to?: string; cc?: string; bcc?: string } | undefined,
) {
  if (!headers) return 0;
  const addresses = new Set<string>();
  for (const header of [headers.to, headers.cc, headers.bcc]) {
    if (!header) continue;
    for (const recipient of splitRecipientList(header)) {
      addresses.add(
        (extractEmailAddress(recipient) || recipient).toLowerCase(),
      );
    }
  }
  return addresses.size;
}
