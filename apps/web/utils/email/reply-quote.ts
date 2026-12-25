import { stripDocumentShellTags } from "@inboxzero/mail-ui/sanitize-html";
import type { ParsedMessage } from "@/utils/types";
import {
  buildQuotedPlainText,
  quotePlainTextContent,
} from "@/utils/email/quoted-plain-text";
import { convertNewlinesToBr, escapeHtml } from "@/utils/string";

export function buildReplyQuote({
  textContent,
  message,
  timeZone,
}: {
  textContent?: string;
  message: Pick<ParsedMessage, "headers" | "textPlain" | "textHtml">;
  timeZone?: string;
}) {
  const quotedHeader = formatReplyQuotedHeader(message.headers, timeZone);

  return {
    dirAttribute: `dir="${detectTextDirection(textContent || "")}"`,
    quotedHeaderHtml: escapeHtml(quotedHeader),
    quotedContentHtml: message.textHtml
      ? unwrapQuotedHtmlDocument(message.textHtml)
      : message.textPlain
        ? convertNewlinesToBr(escapeHtml(message.textPlain))
        : "",
    text: buildQuotedPlainText({
      textContent,
      quotedHeader,
      quotedContent: quotePlainTextContent(message.textPlain),
    }),
  };
}

export function formatReplyQuotedHeader(
  headers: Pick<ParsedMessage["headers"], "date" | "from">,
  timeZone?: string,
) {
  return `On ${formatEmailDate(new Date(headers.date), timeZone)}, ${headers.from} wrote:`;
}

export const DEFAULT_QUOTE_TIME_ZONE = "America/New_York";

/** Format: "Mon, Dec 21, 2026 at 8:57 PM EST" in the given IANA zone. */
export function formatEmailDate(
  date: Date,
  timeZone: string = DEFAULT_QUOTE_TIME_ZONE,
): string {
  if (Number.isNaN(date.getTime())) return "";
  const parts = quoteDateParts(date, timeZone);
  const get = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((part) => part.type === type)?.value ?? "";

  return `${get("weekday")}, ${get("month")} ${get("day")}, ${get("year")} at ${get("hour")}:${get("minute")} ${get("dayPeriod")} ${get("timeZoneName")}`;
}

function quoteDateParts(date: Date, timeZone: string) {
  const options: Intl.DateTimeFormatOptions = {
    weekday: "short",
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
    timeZoneName: "short",
  };
  try {
    return new Intl.DateTimeFormat("en-US", {
      ...options,
      timeZone,
    }).formatToParts(date);
  } catch {
    return new Intl.DateTimeFormat("en-US", {
      ...options,
      timeZone: DEFAULT_QUOTE_TIME_ZONE,
    }).formatToParts(date);
  }
}

/**
 * Strips full-document shell tags (`<!doctype>`, `<html>`, `<head>...</head>`,
 * `<body>`) before embedding a message inside a reply or forward quote so the
 * recipient's HTML parser does not hoist quoted attributes or stylesheets onto
 * the outer message.
 */
export function unwrapQuotedHtmlDocument(html: string): string {
  return stripDocumentShellTags(html).trim();
}

function detectTextDirection(text: string): "ltr" | "rtl" {
  // Basic RTL detection - checks for RTL characters at the start of the text
  const rtlRegex =
    /[\u0591-\u07FF\u200F\u202B\u202E\uFB1D-\uFDFD\uFE70-\uFEFC]/;
  return rtlRegex.test(text.trim().charAt(0)) ? "rtl" : "ltr";
}
