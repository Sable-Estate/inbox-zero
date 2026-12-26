import { t } from "@lingui/core/macro";
import type { I18n } from "@lingui/core";

// The page only forwards. It names no file, sender or preview, and the script
// never waits for its report: the file opens at once.
export function renderSentFileLinkPage({
  i18n,
  language,
  targetUrl,
  reportPath,
}: {
  i18n: I18n;
  language: string;
  targetUrl: string;
  reportPath: string;
}) {
  const openFile = t(i18n)`Open file`;
  const script = `(function(){var to=${scriptString(targetUrl)};try{if(document.visibilityState==="visible"&&navigator.webdriver!==true&&navigator.sendBeacon){navigator.sendBeacon(${scriptString(reportPath)});}}catch(e){}location.replace(to);})();`;
  return `<!doctype html>
<html lang="${escapeHtml(language)}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><meta name="referrer" content="no-referrer"><meta name="color-scheme" content="light dark"><title>${escapeHtml(openFile)}</title>${STYLE}</head><body><main><a class="button" href="${escapeHtml(targetUrl)}" rel="noreferrer noopener">${escapeHtml(openFile)}</a></main><script>${script}</script></body></html>`;
}

export function renderSentFileLinkErrorPage({
  i18n,
  language,
}: {
  i18n: I18n;
  language: string;
}) {
  const message = t(i18n)`This link doesn't work`;
  return `<!doctype html>
<html lang="${escapeHtml(language)}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><meta name="referrer" content="no-referrer"><meta name="color-scheme" content="light dark"><title>${escapeHtml(message)}</title>${STYLE}</head><body><main><p>${escapeHtml(message)}</p></main></body></html>`;
}

const STYLE =
  "<style>html{color-scheme:light dark}body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;font:16px/1.5 system-ui,sans-serif;background:#fff;color:#111}main{padding:24px;text-align:center}.button{display:inline-block;padding:14px 28px;border-radius:8px;background:#111;color:#fff;text-decoration:none;font-weight:600}.button:focus-visible{outline:3px solid #2563eb;outline-offset:3px}@media(prefers-color-scheme:dark){body{background:#111;color:#eee}.button{background:#eee;color:#111}}</style>";

function escapeHtml(value: string) {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function scriptString(value: string) {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}
