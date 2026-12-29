import type { Event } from "@sentry/nextjs";
import {
  CONTENT_FIELD_NAMES,
  normalizeRedactionFieldName,
  REDACTED_FIELD_NAMES,
  SENSITIVE_FIELD_NAMES,
} from "@/utils/redact-fields";

const REDACTED = "[redacted]";
const MAX_DEPTH = 10;

const REDACT_KEYS = new Set<string>(
  [
    ...REDACTED_FIELD_NAMES,
    ...CONTENT_FIELD_NAMES,
    ...SENSITIVE_FIELD_NAMES,
    "attendees",
    "organizerEmail",
    "title",
    "description",
  ].map(normalizeRedactionFieldName),
);

// Sentry is a third party. Before sending an event, redact PII/secrets from the
// fields where captureException context and request data land. We redact (not
// hash) so this stays client- and edge-safe (no node:crypto). event.user.email
// is intentionally left alone: it is the authenticated user's own email, which
// the logging policy allows.
export function scrubSentryEvent<T extends Event>(event: T): T {
  if (event.extra) event.extra = redactPii(event.extra);
  if (event.contexts) event.contexts = redactPii(event.contexts);
  scrubEditorToken(event);
  if (event.request) {
    const { data, headers, cookies } = event.request;
    if (data) event.request.data = redactPii(data);
    if (headers) event.request.headers = redactPii(headers);
    if (cookies) event.request.cookies = redactPii(cookies);
    // The tracking picture is loaded by mail apps of other people; what they
    // send (user agent, address) is read for sorting and never kept.
    if (isTrackingPictureUrl(event.request.url)) {
      event.request.headers = undefined;
      if (event.user) event.user.ip_address = undefined;
    }
  }
  return event;
}

// Wired into Sentry.init as beforeSend / beforeSendTransaction across all
// runtimes. scrubSentryEvent is generic over the event type, so it instantiates
// to ErrorEvent / TransactionEvent at each call site (both share the scrubbed
// fields). Aliased rather than re-typed to avoid importing TransactionEvent,
// which @sentry/nextjs does not re-export.
export const beforeSend = scrubSentryEvent;

// A load of the tracking picture is made by a stranger's mail app. Its trace
// data and spans hold their user agent and address, so the transaction is not
// sent at all.
export function beforeSendTransaction<T extends Event>(event: T): T | null {
  if (isTrackingPictureTransaction(event) || isEditorFileCall(event))
    return null;
  return scrubSentryEvent(event);
}

// The document editor sends its access token in the address of every file
// call. Those addresses never leave with an event, and their transactions
// (whose spans repeat the address) are not sent.
const EDITOR_PATH = "/api/wopi/";

function isEditorFileCall(event: Event) {
  const traceData = event.contexts?.trace?.data;
  return [
    event.transaction,
    event.request?.url,
    ...TRACE_URL_KEYS.map((key) => traceData?.[key]),
  ].some((value) => typeof value === "string" && value.includes(EDITOR_PATH));
}

function scrubEditorToken(event: Event) {
  if (!isEditorFileCall(event)) return;
  if (event.request) {
    if (event.request.url) event.request.url = event.request.url.split("?")[0];
    event.request.query_string = undefined;
  }
  const traceData = event.contexts?.trace?.data;
  if (traceData)
    for (const key of [...TRACE_URL_KEYS, "url.query", "http.query"])
      if (typeof traceData[key] === "string")
        traceData[key] = traceData[key].split("?")[0];
}

function isTrackingPictureTransaction(event: Event) {
  const traceData = event.contexts?.trace?.data;
  const candidates = [
    event.transaction,
    event.request?.url,
    ...TRACE_URL_KEYS.map((key) => traceData?.[key]),
  ];
  return candidates.some(
    (value) => typeof value === "string" && isTrackingPictureUrl(value),
  );
}

const TRACE_URL_KEYS = [
  "url.full",
  "url.path",
  "http.url",
  "http.target",
  "http.route",
  "next.route",
];

// Takes a URL, a path, or a transaction name such as "GET /t/[token]".
function isTrackingPictureUrl(url: string | undefined) {
  if (!url) return false;
  try {
    const withoutMethod = url.replace(/^[A-Za-z]+\s+(?=\/|https?:)/, "");
    return /^\/[tf]\//.test(
      new URL(withoutMethod, "https://example.invalid").pathname,
    );
  } catch {
    return false;
  }
}

function redactPii<T>(value: T, depth = 0): T {
  if (depth > MAX_DEPTH) return REDACTED as T;
  if (value === null || value === undefined) return value;

  if (Array.isArray(value)) {
    return value.map((item) => redactPii(item, depth + 1)) as T;
  }

  if (!isPlainObject(value)) return value;

  // Calendar events always have attendees, even when the list is empty.
  // Drop the entire payload so new provider fields stay private too.
  if (Array.isArray(value.attendees)) return REDACTED as T;

  const result: Record<string, unknown> = {};
  for (const [key, nested] of Object.entries(value)) {
    result[key] = REDACT_KEYS.has(normalizeRedactionFieldName(key))
      ? REDACTED
      : redactPii(nested, depth + 1);
  }
  return result as T;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}
