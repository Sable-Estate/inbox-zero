// Everything that depends on how Gmail's page is built is in this file. Gmail's
// page is not a documented interface: if it changes, a selector here stops
// matching, nothing is added, and mail goes out without the picture.
export const SELECTORS = {
  // The rich-text message body. Plain-text mode has a textarea instead, so it
  // never matches and plain-text mail gets nothing.
  composeBody:
    'div[role="textbox"][aria-label="Message Body"][contenteditable="true"]',
  plainTextBody: 'textarea[aria-label="Message Body"], textarea[name="body"]',
  // Send. "More send options" does not start with "Send".
  sendButton: '[role="button"][aria-label^="Send"]',
  // Choosing a time for a scheduled send.
  scheduleSend:
    '[role="menuitem"][aria-label^="Schedule send"], [role="button"][aria-label^="Schedule send"]',
  // Quoted earlier mail, which may hold an older picture.
  quote: ".gmail_quote, blockquote",
  accountButton: 'a[aria-label^="Google Account"]',
} as const;

const ADDRESS = String.raw`[\w.+'-]+@[\w-]+(?:\.[\w-]+)+`;
// "Inbox (2) - person@example.com - Gmail": the mailbox is always right before
// "Gmail", so an address in a subject in front of it is not taken.
const TITLE_PATTERN = new RegExp(
  String.raw`[-–]\s*(${ADDRESS})\s*[-–]\s*Gmail\s*$`,
  "i",
);
const BUTTON_PATTERN = new RegExp(ADDRESS);

/** The address of the open mailbox, and nothing else from the page. */
export function readMailboxAddress(doc: Document): string | null {
  const fromTitle = doc.title.match(TITLE_PATTERN)?.[1];
  if (fromTitle) return fromTitle.toLowerCase();
  const label = doc
    .querySelector(SELECTORS.accountButton)
    ?.getAttribute("aria-label");
  return label?.match(BUTTON_PATTERN)?.[0]?.toLowerCase() ?? null;
}
