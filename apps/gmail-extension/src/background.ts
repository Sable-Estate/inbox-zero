import { createMailboxMemory, requestPictureAddress } from "./address";

// Kept only while the worker runs; a pop-out window after it slept gets nothing.
const mailboxFor = createMailboxMemory();

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const request = readRequest(message);
  const fromGmail =
    sender.id === chrome.runtime.id &&
    sender.url?.startsWith("https://mail.google.com/");
  if (!request || !fromGmail) return;

  const mailbox = mailboxFor(request);
  if (!mailbox) {
    // Only a pop-out whose main page has not reported yet may be asked again.
    sendResponse({
      address: null,
      retry: request.popOut && request.account !== null,
    });
    return;
  }
  requestPictureAddress({ origin: __RAVEN_ORIGIN__, mailbox }).then(
    (address) => sendResponse({ address }),
    () => sendResponse({ address: null }),
  );
  return true;
});

function readRequest(message: unknown) {
  if (typeof message !== "object" || message === null) return null;
  const { type, mailbox, account, popOut } = message as Record<string, unknown>;
  const validMailbox =
    mailbox === null || (typeof mailbox === "string" && mailbox.length <= 320);
  const validAccount =
    account === null ||
    (typeof account === "string" && /^\d{1,3}$/.test(account));
  return type === "address" &&
    validMailbox &&
    validAccount &&
    typeof popOut === "boolean"
    ? {
        mailbox: mailbox as string | null,
        account: account as string | null,
        popOut,
      }
    : null;
}
