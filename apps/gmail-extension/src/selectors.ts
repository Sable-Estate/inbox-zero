// Everything that depends on how Gmail's page is built is in this file. Gmail's
// page is not a documented interface: if it changes, a selector here stops
// matching, nothing is added, and mail goes out without the picture.
export const SELECTORS = {
  // The rich-text message body. Plain-text mode has a textarea instead, so it
  // never matches and plain-text mail gets nothing.
  // To be checked in the real Gmail.
  composeBody:
    'div[role="textbox"][aria-label="Message Body"][contenteditable="true"]',
  // To be checked in the real Gmail.
  plainTextBody: 'textarea[aria-label="Message Body"], textarea[name="body"]',
  // Send. "More send options" does not start with "Send". To be checked in the
  // real Gmail.
  sendButton:
    '[role="button"][aria-label="Send"], [role="button"][aria-label^="Send ("], [role="button"][aria-label^="Send \u202a("]',
  // The arrow beside Send, which opens the menu with "Schedule send". Clicking
  // it only notes which window is meant. To be checked in the real Gmail.
  sendOptions: '[role="button"][aria-label="More send options"]',
  // Scheduled send: the picture is added only with the last confirming click,
  // never when the menus open. English labels only for now.
  // A choice in the time menu, such as "Tomorrow morning". "Pick date & time"
  // is not one: it only opens the date picker. To be checked in the real Gmail.
  scheduleChoice:
    '[role="menuitem"][aria-label*="morning"], [role="menuitem"][aria-label*="afternoon"]',
  // The button that confirms a time chosen in the date picker. To be checked in
  // the real Gmail.
  scheduleConfirm: '[role="button"][aria-label="Schedule send"]',
  // Quoted earlier mail, which may hold an older picture.
  quote: ".gmail_quote, blockquote",
  // To be checked in the real Gmail.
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

/** The account number in the address: mail.google.com/mail/u/1/ gives "1". */
export function readAccountNumber(pathname: string): string | null {
  return pathname.match(/^\/mail\/u\/(\d{1,3})(?:\/|$)/)?.[1] ?? null;
}

// Any page with its own address for a view (a compose window from a mailto
// link, a pop-out, a print view) is not the main page, whose title says the
// mailbox. To be checked in the real Gmail.
export function isPopOutWindow(search: string): boolean {
  return new URLSearchParams(search).has("view");
}
