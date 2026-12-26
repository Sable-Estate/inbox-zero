import { readMailboxAddress, SELECTORS } from "./selectors";

/**
 * Adds the read-status picture to a message at the moment of sending, and only
 * if the address is already there. It never waits for anything, never cancels
 * or repeats a send, and leaves the page alone when anything is missing.
 */
const MAX_POP_OUT_ASKS = 5;
const POP_OUT_RETRY_MS = 500;
const MENU_PARTS = '[role="menu"], [role="menuitem"]';

export function startComposeWatcher({
  document: doc,
  origin,
  requestAddress,
  popOut = false,
  isTrusted = (event) => event.isTrusted,
  isActive = () => true,
}: {
  document: Document;
  origin: string;
  /**
   * The mailbox is null only in a pop-out window, where the page does not say.
   * `retry` says that the worker may know it a moment later.
   */
  requestAddress: (
    mailbox: string | null,
  ) => Promise<{ address: string | null; retry?: boolean }>;
  popOut?: boolean;
  isTrusted?: (event: Event) => boolean;
  /** False once the extension was switched off or updated under an open page. */
  isActive?: () => boolean;
}) {
  const seen = new WeakSet<Element>();
  const addresses = new WeakMap<Element, string>();
  // Windows that opened before the mailbox address could be read.
  const waiting = new Set<Element>();
  const retryTimers = new Set<ReturnType<typeof setTimeout>>();
  let stopped = false;
  let added: Node[] = [];
  let frame: number | null = null;
  // The window whose send options were opened last; one schedule click uses it.
  let optionsBody: Element | null = null;
  // Whether the menu was open when the arrow beside Send was pressed: Gmail may
  // change it before the click arrives.
  let menuOpenAtPress: boolean | null = null;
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
    stopped = true;
    observer.disconnect();
    for (const timer of retryTimers) clearTimeout(timer);
    retryTimers.clear();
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
    for (const body of [...waiting]) {
      if (body.isConnected) register(body);
      else waiting.delete(body);
    }
  }

  function register(body: Element) {
    if (seen.has(body)) return;
    // A pop-out window never reads its page: the title may be a mail subject.
    const mailbox = popOut ? null : readMailboxAddress(doc);
    if (!mailbox && !popOut) {
      waiting.add(body);
      return;
    }
    waiting.delete(body);
    seen.add(body);
    ask(body, mailbox, 1);
  }

  function ask(body: Element, mailbox: string | null, attempt: number) {
    requestAddress(mailbox).then(
      ({ address, retry }) => {
        if (address && isOurAddress(address, origin)) {
          addresses.set(body, address);
        } else if (retry && popOut && !stopped && attempt < MAX_POP_OUT_ASKS) {
          // The worker may learn the mailbox from the main page a moment later.
          const timer = setTimeout(() => {
            retryTimers.delete(timer);
            if (body.isConnected) ask(body, mailbox, attempt + 1);
          }, POP_OUT_RETRY_MS);
          retryTimers.add(timer);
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
      optionsBody = null;
      addPicture(findBody(target));
    }
    menuOpenAtPress =
      target instanceof Element && target.closest(SELECTORS.sendOptions)
        ? isMenuOpen(target)
        : null;
  }

  function onClick(event: MouseEvent) {
    const target = event.target;
    const pressedOpen = menuOpenAtPress;
    menuOpenAtPress = null;
    if (!isTrusted(event) || !(target instanceof Element)) return;
    if (!target.closest(sendOrSchedule)) {
      // The options menu was dismissed: a later menu entry is not a schedule.
      if (!isInsideMenu(target)) optionsBody = null;
      return;
    }
    const body = findBody(target);
    if (target.closest(SELECTORS.sendOptions)) {
      const wasOpen = pressedOpen ?? isMenuOpen(target);
      optionsBody = wasOpen ? null : body;
    } else if (target.closest(SELECTORS.sendButton)) {
      optionsBody = null;
      addPicture(body);
    } else {
      // A menu entry counts once, and only after send options were opened.
      const scheduled = optionsBody;
      optionsBody = null;
      addPicture(scheduled);
    }
  }

  function onKeydown(event: KeyboardEvent) {
    const target = event.target;
    if (!isTrusted(event) || !(target instanceof Element)) return;
    if (event.key === "Escape") optionsBody = null;
    const opensOptions =
      (event.key === "Enter" || event.key === " ") &&
      target.closest(SELECTORS.sendOptions);
    if (opensOptions)
      optionsBody = isMenuOpen(target) ? null : findBody(target);
    const choosesTime =
      (event.key === "Enter" || event.key === " ") &&
      target.closest(
        `${SELECTORS.scheduleChoice}, ${SELECTORS.scheduleConfirm}`,
      );
    if (choosesTime) {
      // Counts like the click that follows: once, and only after send options
      // were opened.
      const scheduled = optionsBody;
      optionsBody = null;
      addPicture(scheduled);
    }
    const sends =
      (event.key === "Enter" && (event.ctrlKey || event.metaKey)) ||
      ((event.key === "Enter" || event.key === " ") &&
        target.closest(SELECTORS.sendButton));
    if (sends) {
      optionsBody = null;
      addPicture(findBody(target));
    }
  }

  function onFocusIn(event: FocusEvent) {
    const body = event.target instanceof Element && findBody(event.target);
    if (!body) return;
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

  // Pressing the arrow beside Send while its menu is open closes the menu.
  function isMenuOpen(target: Element) {
    return (
      target.closest(SELECTORS.sendOptions)?.getAttribute("aria-expanded") ===
      "true"
    );
  }

  // A menu, or a dialog such as a date picker that is not a message window.
  function isInsideMenu(target: Element) {
    if (target.closest(MENU_PARTS)) return true;
    const dialog = target.closest('[role="dialog"]');
    return dialog !== null && !dialog.querySelector(anyBody);
  }

  function addPicture(body: Element | null) {
    if (
      !isActive() ||
      !body?.isConnected ||
      !body.matches(SELECTORS.composeBody)
    )
      return;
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
