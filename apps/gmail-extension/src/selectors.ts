// Everything that depends on how Gmail's page is built is in this file. Gmail's
// page is not a documented interface: if it changes, a selector here stops
// matching, nothing is added, and mail goes out without the picture.
export const SELECTORS = {
  // The rich-text message body. Plain-text mode has a textarea instead, so it
  // never matches and plain-text mail gets nothing.
  composeBody:
    'div[role="textbox"][aria-label="Message Body"][contenteditable="true"]',
  // Send. "More send options" does not start with "Send".
  sendButton: '[role="button"][aria-label^="Send"]',
  // Choosing a time for a scheduled send.
  scheduleSend:
    '[role="menuitem"][aria-label^="Schedule send"], [role="button"][aria-label^="Schedule send"]',
  // Quoted earlier mail, which may hold an older picture.
  quote: ".gmail_quote, blockquote",
  accountButton: 'a[aria-label^="Google Account"]',
} as const;

const ADDRESS_PATTERN = /[\w.+'-]+@[\w-]+(?:\.[\w-]+)+/;

/** The address of the open mailbox, and nothing else from the page. */
export function readMailboxAddress(doc: Document): string | null {
  const fromTitle = doc.title.match(ADDRESS_PATTERN)?.[0];
  if (fromTitle) return fromTitle.toLowerCase();
  const label = doc
    .querySelector(SELECTORS.accountButton)
    ?.getAttribute("aria-label");
  return label?.match(ADDRESS_PATTERN)?.[0]?.toLowerCase() ?? null;
}
