import { readMailboxAddress, SELECTORS } from "./selectors";

/**
 * Adds the read-status picture to a message at the moment of sending, and only
 * if the address is already there. It never waits for anything, never cancels
 * or repeats a send, and leaves the page alone when anything is missing.
 */
const MAX_POP_OUT_ASKS = 5;

export function startComposeWatcher({
  document: doc,
  origin,
  requestAddress,
  popOut = false,
  isTrusted = (event) => event.isTrusted,
}: {
  document: Document;
  origin: string;
  /** The mailbox is null only in a pop-out window, where the page does not say. */
  requestAddress: (mailbox: string | null) => Promise<string | null>;
  popOut?: boolean;
  isTrusted?: (event: Event) => boolean;
}) {
  const seen = new WeakSet<Element>();
  const addresses = new WeakMap<Element, string>();
  // Windows that opened before the mailbox address could be read.
  const waiting = new Map<Element, number>();
  let added: Node[] = [];
  let frame: number | null = null;
  let lastBody: Element | null = null;
  const anyBody = `${SELECTORS.composeBody}, ${SELECTORS.plainTextBody}`;
  const sendOrSchedule = `${SELECTORS.sendButton}, ${SELECTORS.sendOptions}, ${SELECTORS.scheduleChoice}, ${SELECTORS.scheduleConfirm}`;

  const observer = new MutationObserver((records) => {
    // A hidden tab gets no frames; it is scanned once when shown again.
    if (doc.hidden) return;
    for (const record of records) added.push(...record.addedNodes);
    frame ??= requestFrame(scanAdded);
  });
  observer.observe(doc.body, { childList: true, subtree: true });
  doc.addEventListener("pointerdown", onPointerDown, true);
  doc.addEventListener("click", onClick, true);
  doc.addEventListener("keydown", onKeydown, true);
  doc.addEventListener("focusin", onFocusIn, true);
  doc.addEventListener("visibilitychange", onVisible);
  scanAll();

  return () => {
    observer.disconnect();
    if (frame !== null) cancelFrame(frame);
    doc.removeEventListener("pointerdown", onPointerDown, true);
    doc.removeEventListener("click", onClick, true);
    doc.removeEventListener("keydown", onKeydown, true);
    doc.removeEventListener("focusin", onFocusIn, true);
    doc.removeEventListener("visibilitychange", onVisible);
  };

  function requestFrame(callback: () => void) {
    return (doc.defaultView ?? window).requestAnimationFrame(callback);
  }

  function cancelFrame(id: number) {
    (doc.defaultView ?? window).cancelAnimationFrame(id);
  }

  function scanAll() {
    for (const body of doc.querySelectorAll(SELECTORS.composeBody)) {
      register(body);
    }
  }

  // Only what was added since the last frame is searched.
  function scanAdded() {
    frame = null;
    const nodes = added;
    added = [];
    for (const node of nodes) {
      if (!(node instanceof Element) || !node.isConnected) continue;
      if (node.matches(SELECTORS.composeBody)) register(node);
      else if (node.firstElementChild) {
        for (const body of node.querySelectorAll(SELECTORS.composeBody)) {
          register(body);
        }
      }
    }
    for (const body of [...waiting.keys()]) {
      if (body.isConnected) register(body);
      else waiting.delete(body);
    }
  }

  function register(body: Element) {
    if (seen.has(body)) return;
    const mailbox = readMailboxAddress(doc);
    if (!mailbox && !popOut) {
      waiting.set(body, 0);
      return;
    }
    const asked = (waiting.get(body) ?? 0) + 1;
    waiting.delete(body);
    seen.add(body);
    requestAddress(mailbox).then(
      (address) => {
        if (address && isOurAddress(address, origin)) {
          addresses.set(body, address);
        } else if (!mailbox && asked < MAX_POP_OUT_ASKS) {
          // A pop-out window may learn its mailbox a moment later.
          seen.delete(body);
          waiting.set(body, asked);
        }
      },
      () => {},
    );
  }

  function onVisible() {
    if (!doc.hidden) scanAll();
  }

  // Before Gmail's own handler reads the mail, which may be before the click.
  function onPointerDown(event: PointerEvent) {
    const target = event.target;
    if (!isTrusted(event) || event.button !== 0) return;
    if (target instanceof Element && target.closest(SELECTORS.sendButton)) {
      addPicture(findBody(target));
    }
  }

  function onClick(event: MouseEvent) {
    const target = event.target;
    if (!isTrusted(event) || !(target instanceof Element)) return;
    if (!target.closest(sendOrSchedule)) return;
    const body = findBody(target);
    if (target.closest(SELECTORS.sendOptions)) {
      if (body) lastBody = body;
    } else if (target.closest(SELECTORS.sendButton)) addPicture(body);
    else addPicture(body ?? lastBody);
  }

  function onKeydown(event: KeyboardEvent) {
    const target = event.target;
    if (!isTrusted(event) || !(target instanceof Element)) return;
    const sends =
      (event.key === "Enter" && (event.ctrlKey || event.metaKey)) ||
      ((event.key === "Enter" || event.key === " ") &&
        target.closest(SELECTORS.sendButton));
    if (sends) addPicture(findBody(target));
  }

  function onFocusIn(event: FocusEvent) {
    const body = event.target instanceof Element && findBody(event.target);
    if (!body) return;
    lastBody = body;
    if (body.matches(SELECTORS.composeBody)) register(body);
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
