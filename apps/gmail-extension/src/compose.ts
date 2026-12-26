import { readMailboxAddress, SELECTORS } from "./selectors";

/**
 * Adds the read-status picture to a message at the moment of sending, and only
 * if the address is already there. It never waits for anything, never cancels
 * or repeats a send, and leaves the page alone when anything is missing.
 */
export function startComposeWatcher({
  document: doc,
  origin,
  requestAddress,
}: {
  document: Document;
  origin: string;
  requestAddress: (mailbox: string) => Promise<string | null>;
}) {
  const seen = new WeakSet<Element>();
  const addresses = new WeakMap<Element, string>();
  let lastBody: Element | null = null;
  const anyBody = `${SELECTORS.composeBody}, ${SELECTORS.plainTextBody}`;

  const observer = new MutationObserver(scan);
  observer.observe(doc.body, { childList: true, subtree: true });
  doc.addEventListener("click", onClick, true);
  doc.addEventListener("keydown", onKeydown, true);
  doc.addEventListener("focusin", onFocusIn, true);
  scan();

  return () => {
    observer.disconnect();
    doc.removeEventListener("click", onClick, true);
    doc.removeEventListener("keydown", onKeydown, true);
    doc.removeEventListener("focusin", onFocusIn, true);
  };

  function scan() {
    for (const body of doc.querySelectorAll(SELECTORS.composeBody)) {
      if (seen.has(body)) continue;
      const mailbox = readMailboxAddress(doc);
      if (!mailbox) continue;
      seen.add(body);
      requestAddress(mailbox).then(
        (address) => {
          if (address && isOurAddress(address, origin)) {
            addresses.set(body, address);
          }
        },
        () => {},
      );
    }
  }

  function onClick(event: MouseEvent) {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const body = findBody(target);
    if (target.closest(SELECTORS.sendButton)) {
      addPicture(body);
    } else if (target.closest(SELECTORS.scheduleSend)) {
      addPicture(body ?? lastBody);
    }
    if (body) lastBody = body;
  }

  function onKeydown(event: KeyboardEvent) {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const sends =
      (event.key === "Enter" && (event.ctrlKey || event.metaKey)) ||
      ((event.key === "Enter" || event.key === " ") &&
        target.closest(SELECTORS.sendButton));
    if (sends) addPicture(findBody(target));
  }

  function onFocusIn(event: FocusEvent) {
    const body = event.target instanceof Element && findBody(event.target);
    if (body) lastBody = body;
  }

  // The message body of the window that holds this element: the nearest
  // ancestor with exactly one body, of either kind. With several windows in
  // reach it is unclear which is meant, so it is none.
  function findBody(from: Element) {
    const own = from.closest(anyBody);
    if (own) return own;
    for (let node = from.parentElement; node; node = node.parentElement) {
      const bodies = node.querySelectorAll(anyBody);
      if (bodies.length === 1) return bodies[0];
      if (bodies.length > 1) return null;
    }
    return null;
  }

  function addPicture(body: Element | null) {
    if (!body?.isConnected || !body.matches(SELECTORS.composeBody)) return;
    const address = addresses.get(body);
    if (!address || hasOwnPicture(body, origin)) return;

    const picture = doc.createElement("img");
    picture.setAttribute("src", address);
    picture.setAttribute("width", "1");
    picture.setAttribute("height", "1");
    picture.setAttribute("alt", "");
    body.appendChild(picture);
  }
}

function isOurAddress(address: string, origin: string) {
  try {
    const url = new URL(address);
    return (
      url.origin === origin && /^\/t\/[A-Za-z0-9_-]{32}$/.test(url.pathname)
    );
  } catch {
    return false;
  }
}

// After Undo the same window comes back with the picture in it.
function hasOwnPicture(body: Element, origin: string) {
  return [...body.querySelectorAll("img")].some(
    (picture) =>
      !picture.closest(SELECTORS.quote) &&
      isOurAddress(picture.getAttribute("src") ?? "", origin),
  );
}
