import { requestPictureAddress } from "./address";

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const mailbox = readMailbox(message);
  const fromGmail =
    sender.id === chrome.runtime.id &&
    sender.url?.startsWith("https://mail.google.com/");
  if (!mailbox || !fromGmail) return;

  requestPictureAddress({ origin: __RAVEN_ORIGIN__, mailbox }).then(
    (address) => sendResponse({ address }),
    () => sendResponse({ address: null }),
  );
  return true;
});

function readMailbox(message: unknown) {
  if (typeof message !== "object" || message === null) return null;
  const { type, mailbox } = message as { type?: unknown; mailbox?: unknown };
  return type === "address" &&
    typeof mailbox === "string" &&
    mailbox.length <= 320
    ? mailbox
    : null;
}
