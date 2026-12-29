import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  type Mock,
  vi,
} from "vitest";
import { startComposeWatcher } from "./compose";
import { addCompose, buildGmailPage } from "./gmail-page.test-helper";

const ORIGIN = "https://app.example.com";
const ADDRESS = `${ORIGIN}/t/abcdefghijklmnopqrstuvwxyz012345`;

let stop: () => void;
type Reply = { address: string | null; retry?: boolean };
let requestAddress: Mock<(mailbox: string | null) => Promise<Reply>>;

beforeEach(() => {
  requestAddress = vi.fn(
    async (_mailbox: string | null): Promise<Reply> => ({ address: ADDRESS }),
  );
});

afterEach(() => {
  stop?.();
  document.body.innerHTML = "";
});

describe("compose watcher", () => {
  it("adds a bare picture at the click on Send", async () => {
    const page = await open();
    page.send.click();

    const pictures = page.body.querySelectorAll("img");
    expect(pictures).toHaveLength(1);
    expect(pictures[0].getAttribute("src")).toBe(ADDRESS);
    expect(pictures[0].getAttribute("width")).toBe("1");
    expect(pictures[0].getAttribute("height")).toBe("1");
    expect(pictures[0].getAttribute("alt")).toBe("");
    expect(pictures[0].hasAttribute("style")).toBe(false);
  });

  it.each([
    ["Ctrl+Enter", { ctrlKey: true }],
    ["Cmd+Enter", { metaKey: true }],
  ])("adds it at %s in the message body", async (_name, modifier) => {
    const page = await open();
    page.body.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Enter",
        bubbles: true,
        cancelable: true,
        ...modifier,
      }),
    );
    expect(page.body.querySelectorAll("img")).toHaveLength(1);
  });

  it("does not add it for a plain Enter", async () => {
    const page = await open();
    page.body.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );
    expect(page.body.querySelectorAll("img")).toHaveLength(0);
  });

  it("adds it when a send time is chosen in a menu outside the window", async () => {
    const page = await open();
    page.moreOptions.click();
    document.querySelector<HTMLElement>("#schedule-choice")?.click();
    expect(page.body.querySelectorAll("img")).toHaveLength(1);
  });

  it("adds it with the button that confirms a chosen time", async () => {
    const page = await open();
    page.moreOptions.click();
    document.querySelector<HTMLElement>("#schedule-confirm")?.click();
    expect(page.body.querySelectorAll("img")).toHaveLength(1);
  });

  it.each([
    "#schedule-open",
    "#schedule-pick",
  ])("does not add it when the schedule menu is opened or a date is still to be picked (%s)", async (id) => {
    const page = await open();
    page.moreOptions.click();
    document.querySelector<HTMLElement>(id)?.click();
    expect(page.body.querySelectorAll("img")).toHaveLength(0);
  });

  it("adds one picture at pointerdown on Send and the click after it", async () => {
    const page = await open();
    page.send.dispatchEvent(
      new MouseEvent("pointerdown", { bubbles: true, button: 0 }),
    );
    expect(page.body.querySelectorAll("img")).toHaveLength(1);
    page.send.click();
    expect(page.body.querySelectorAll("img")).toHaveLength(1);
  });

  it("ignores pointerdown of another button and pointerdown outside Send", async () => {
    const page = await open();
    page.send.dispatchEvent(
      new MouseEvent("pointerdown", { bubbles: true, button: 2 }),
    );
    page.moreOptions.dispatchEvent(
      new MouseEvent("pointerdown", { bubbles: true, button: 0 }),
    );
    expect(page.body.querySelectorAll("img")).toHaveLength(0);
  });

  it("counts only events the browser marks as trusted", async () => {
    const page = await open({ trusted: false });
    page.send.dispatchEvent(
      new MouseEvent("pointerdown", { bubbles: true, button: 0 }),
    );
    page.send.click();
    page.body.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Enter",
        ctrlKey: true,
        bubbles: true,
      }),
    );
    document.querySelector<HTMLElement>("#schedule-choice")?.click();
    expect(page.body.querySelectorAll("img")).toHaveLength(0);
  });

  it("looks for windows only among what was added, once per frame", async () => {
    await open();
    const search = vi.spyOn(Element.prototype, "querySelectorAll");
    const searchDocument = vi.spyOn(Document.prototype, "querySelectorAll");
    for (let i = 0; i < 1000; i++) {
      document.body.appendChild(document.createElement("span"));
    }
    await flush();

    expect(
      search.mock.calls.length + searchDocument.mock.calls.length,
    ).toBeLessThan(10);
    expect(searchDocument).not.toHaveBeenCalled();
  });

  it("looks for the mail only when the click is on a send or schedule element", async () => {
    const page = await open();
    const search = vi.spyOn(Element.prototype, "querySelectorAll");
    page.root.click();
    document.querySelector<HTMLElement>("#inbox")?.click();
    expect(search).not.toHaveBeenCalled();
  });

  it("puts a scheduled send into the window whose send options were opened last, without moving focus", async () => {
    const first = await open();
    const second = addCompose();
    await flush();
    first.body.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    second.moreOptions.click();
    document.querySelector<HTMLElement>("#schedule-choice")?.click();
    expect(first.body.querySelectorAll("img")).toHaveLength(0);
    expect(second.body.querySelectorAll("img")).toHaveLength(1);
  });

  it("does not take another button whose label starts with Send for Send", async () => {
    const page = await open();
    const other = document.createElement("div");
    other.setAttribute("role", "button");
    other.setAttribute("aria-label", "Send message");
    document.body.appendChild(other);
    other.click();
    page.send.dispatchEvent(
      new MouseEvent("pointerdown", { bubbles: true, button: 0 }),
    );
    expect(page.body.querySelectorAll("img")).toHaveLength(1);
    page.body.querySelector("img")?.remove();
    other.dispatchEvent(
      new MouseEvent("pointerdown", { bubbles: true, button: 0 }),
    );
    other.click();
    expect(page.body.querySelectorAll("img")).toHaveLength(0);
  });

  it("finds a window whose attributes come after it was added, when it is focused", async () => {
    await open();
    const root = document.createElement("div");
    const body = document.createElement("div");
    root.appendChild(body);
    document.body.appendChild(root);
    await flush();
    requestAddress.mockClear();
    body.setAttribute("role", "textbox");
    body.setAttribute("aria-label", "Message Body");
    body.setAttribute("contenteditable", "true");
    body.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    expect(requestAddress).toHaveBeenCalledTimes(1);
  });

  it("scans once when a hidden tab becomes visible instead of keeping every change", async () => {
    await open();
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    addCompose();
    await flush();
    expect(requestAddress).toHaveBeenCalledTimes(1);
    hidden.mockReturnValue(false);
    document.dispatchEvent(new Event("visibilitychange"));
    await flush();
    expect(requestAddress).toHaveBeenCalledTimes(2);
  });

  it("does not add it when the send options are opened", async () => {
    const page = await open();
    page.moreOptions.click();
    expect(page.body.querySelectorAll("img")).toHaveLength(0);
  });

  it("adds one picture after Undo and a second send", async () => {
    const page = await open();
    page.send.click();
    page.send.click();
    expect(page.body.querySelectorAll("img")).toHaveLength(1);

    // Gmail may build the window again for Undo: same content, new elements.
    const again = document.createElement("div");
    again.innerHTML = page.root.innerHTML;
    page.root.replaceWith(again);
    await flush();
    again.querySelector<HTMLElement>('[aria-label^="Send"]')?.click();
    again.querySelector<HTMLElement>('[aria-label^="Send"]')?.click();
    expect(again.querySelectorAll("img")).toHaveLength(1);
  });

  it("puts one in each window", async () => {
    const first = await open();
    const second = addCompose();
    await flush();
    first.send.click();
    second.send.click();
    expect(first.body.querySelectorAll("img")).toHaveLength(1);
    expect(second.body.querySelectorAll("img")).toHaveLength(1);
  });

  it("is not held by a server that never answers, and adds nothing later", async () => {
    requestAddress.mockReturnValue(new Promise(() => {}));
    const page = await open();
    const started = performance.now();
    page.send.click();

    expect(performance.now() - started).toBeLessThan(50);
    expect(page.body.querySelectorAll("img")).toHaveLength(0);
  });

  it("adds nothing when the address comes only after the click", async () => {
    let answer: (value: Reply) => void = () => {};
    requestAddress.mockReturnValue(
      new Promise<Reply>((resolve) => {
        answer = resolve;
      }),
    );
    const page = await open();
    page.send.click();
    answer({ address: ADDRESS });
    await flush();
    expect(page.body.querySelectorAll("img")).toHaveLength(0);
  });

  it.each([
    ["the server is down", () => Promise.reject(new Error("down"))],
    ["nobody is signed in", async () => ({ address: null })],
  ])("changes nothing on the page when %s", async (_name, answer) => {
    requestAddress.mockImplementation(answer);
    const page = await open();
    const before = document.body.innerHTML;
    page.send.click();
    expect(document.body.innerHTML).toBe(before);
  });

  it("never cancels, delays or repeats the send", async () => {
    const page = await open();
    const seen: Event[] = [];
    page.send.addEventListener("click", (event) => seen.push(event));
    const parent = vi.fn();
    document.body.addEventListener("click", parent);

    page.send.click();

    expect(seen).toHaveLength(1);
    expect(seen[0].defaultPrevented).toBe(false);
    expect(parent).toHaveBeenCalledTimes(1);
  });

  it("does nothing in plain-text mode", async () => {
    const page = await open({ richText: false });
    page.send.click();
    expect(requestAddress).not.toHaveBeenCalled();
    expect(document.querySelectorAll("img")).toHaveLength(0);
  });

  it("ignores an old picture in the quoted text", async () => {
    requestAddress.mockResolvedValue({ address: ADDRESS });
    const page = await open();
    page.body.insertAdjacentHTML(
      "beforeend",
      `<div class="gmail_quote"><img src="${ORIGIN}/t/ZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZ" width="1" height="1" alt=""></div>`,
    );
    page.send.click();
    const own = [...page.body.querySelectorAll("img")].filter(
      (img) => !img.closest(".gmail_quote"),
    );
    expect(own).toHaveLength(1);
  });

  it("ignores an address on another origin", async () => {
    requestAddress.mockResolvedValue({
      address:
        "https://elsewhere.example.net/t/abcdefghijklmnopqrstuvwxyz012345",
    });
    const page = await open();
    page.send.click();
    expect(page.body.querySelectorAll("img")).toHaveLength(0);
  });

  it("puts the picture only in the window that is sent, also next to a plain-text one", async () => {
    const plain = buildGmailPage({ richText: false });
    const rich = addCompose();
    stop = startComposeWatcher({
      document,
      origin: ORIGIN,
      requestAddress,
      isTrusted: () => true,
    });
    await flush();

    plain.send.click();
    expect(rich.body.querySelectorAll("img")).toHaveLength(0);

    rich.send.click();
    expect(rich.body.querySelectorAll("img")).toHaveLength(1);
  });

  it("puts a scheduled send into the window whose send options were opened, also after typing elsewhere", async () => {
    const first = await open();
    const second = addCompose();
    await flush();
    const subject = document.createElement("input");
    second.root.appendChild(subject);

    second.moreOptions.click();
    first.body.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    subject.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    document.querySelector<HTMLElement>("#schedule-choice")?.click();

    expect(first.body.querySelectorAll("img")).toHaveLength(0);
    expect(second.body.querySelectorAll("img")).toHaveLength(1);
  });

  it("adds nothing for a schedule choice when it is unclear which of two windows is meant", async () => {
    const first = await open();
    const second = addCompose();
    await flush();
    document.querySelector<HTMLElement>("#schedule-choice")?.click();
    expect(first.body.querySelectorAll("img")).toHaveLength(0);
    expect(second.body.querySelectorAll("img")).toHaveLength(0);
  });

  it("adds nothing for a menu entry elsewhere in Gmail when no send options were opened", async () => {
    const page = await open();
    page.body.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    document.querySelector<HTMLElement>("#schedule-choice")?.click();
    document.querySelector<HTMLElement>("#schedule-confirm")?.click();
    expect(page.body.querySelectorAll("img")).toHaveLength(0);
  });

  it("adds nothing for a menu entry after the send options were dismissed with Escape or a click elsewhere", async () => {
    const page = await open();
    page.moreOptions.click();
    page.body.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
    document.querySelector<HTMLElement>("#schedule-choice")?.click();
    expect(page.body.querySelectorAll("img")).toHaveLength(0);

    page.moreOptions.click();
    document.querySelector<HTMLElement>("#inbox")?.click();
    document.querySelector<HTMLElement>("#schedule-choice")?.click();
    expect(page.body.querySelectorAll("img")).toHaveLength(0);
  });

  it("still counts a schedule click after a click inside a date picker", async () => {
    const page = await open();
    page.moreOptions.click();
    document.querySelector<HTMLElement>("#schedule-pick")?.click();
    document.querySelector<HTMLElement>("#date-field")?.click();
    document.querySelector<HTMLElement>("#schedule-confirm")?.click();
    expect(page.body.querySelectorAll("img")).toHaveLength(1);
  });

  it("notes the window whose send options were opened with the keyboard", async () => {
    const first = await open();
    const second = addCompose();
    await flush();
    first.moreOptions.click();
    second.moreOptions.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );
    document.querySelector<HTMLElement>("#schedule-choice")?.click();
    expect(first.body.querySelectorAll("img")).toHaveLength(0);
    expect(second.body.querySelectorAll("img")).toHaveLength(1);
  });

  it("counts a schedule click once for the window whose send options were opened", async () => {
    const page = await open();
    page.moreOptions.click();
    document.querySelector<HTMLElement>("#schedule-choice")?.click();
    expect(page.body.querySelectorAll("img")).toHaveLength(1);

    page.body.querySelector("img")?.remove();
    document.querySelector<HTMLElement>("#schedule-choice")?.click();
    expect(page.body.querySelectorAll("img")).toHaveLength(0);
  });

  it("leaves one picture after a press that is cancelled, and still one after the next send", async () => {
    const page = await open();
    page.send.dispatchEvent(
      new MouseEvent("pointerdown", { bubbles: true, button: 0 }),
    );
    // The pointer leaves Send before release: no click follows.
    document.body.dispatchEvent(
      new MouseEvent("pointerup", { bubbles: true, button: 0 }),
    );
    expect(page.body.querySelectorAll("img")).toHaveLength(1);

    page.send.dispatchEvent(
      new MouseEvent("pointerdown", { bubbles: true, button: 0 }),
    );
    page.send.click();
    expect(page.body.querySelectorAll("img")).toHaveLength(1);
  });

  it("counts the arrow beside Send pressed while its menu is open as closing it", async () => {
    const page = await open();
    page.moreOptions.click();
    page.moreOptions.setAttribute("aria-expanded", "true");
    page.moreOptions.click();
    document.querySelector<HTMLElement>("#schedule-choice")?.click();
    expect(page.body.querySelectorAll("img")).toHaveLength(0);

    page.moreOptions.setAttribute("aria-expanded", "false");
    page.moreOptions.click();
    document.querySelector<HTMLElement>("#schedule-choice")?.click();
    expect(page.body.querySelectorAll("img")).toHaveLength(1);
  });

  it("reads the state of the menu from the press when Gmail changes it before the click", async () => {
    const page = await open();
    const press = () =>
      page.moreOptions.dispatchEvent(
        new MouseEvent("pointerdown", { bubbles: true, button: 0 }),
      );
    // Opening: Gmail marks the menu open at the press, before the click.
    press();
    page.moreOptions.setAttribute("aria-expanded", "true");
    page.moreOptions.click();
    document.querySelector<HTMLElement>("#schedule-choice")?.click();
    expect(page.body.querySelectorAll("img")).toHaveLength(1);

    // Closing: Gmail marks it closed at the press.
    page.body.querySelector("img")?.remove();
    press();
    page.moreOptions.setAttribute("aria-expanded", "false");
    page.moreOptions.click();
    page.moreOptions.setAttribute("aria-expanded", "true");
    press();
    page.moreOptions.setAttribute("aria-expanded", "false");
    page.moreOptions.click();
    document.querySelector<HTMLElement>("#schedule-choice")?.click();
    expect(page.body.querySelectorAll("img")).toHaveLength(0);
  });

  it("counts a click in a list or grid of Gmail as outside the send options", async () => {
    const page = await open();
    const grid = document.createElement("div");
    grid.setAttribute("role", "grid");
    const cell = document.createElement("div");
    cell.setAttribute("role", "option");
    grid.appendChild(cell);
    document.body.appendChild(grid);
    page.moreOptions.click();
    cell.click();
    document.querySelector<HTMLElement>("#schedule-choice")?.click();
    expect(page.body.querySelectorAll("img")).toHaveLength(0);
  });

  it.each([
    "Enter",
    " ",
  ])("counts %j on a choice or on the confirm button in the schedule menu once, after the send options were opened", async (key) => {
    const page = await open();
    const press = (selector: string) =>
      document
        .querySelector<HTMLElement>(selector)
        ?.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
    page.moreOptions.click();
    press("#schedule-choice");
    expect(page.body.querySelectorAll("img")).toHaveLength(1);
    // The click that follows adds nothing.
    page.body.querySelector("img")?.remove();
    document.querySelector<HTMLElement>("#schedule-choice")?.click();
    expect(page.body.querySelectorAll("img")).toHaveLength(0);

    page.moreOptions.click();
    press("#schedule-confirm");
    expect(page.body.querySelectorAll("img")).toHaveLength(1);

    // Without opened send options it counts for nothing.
    page.body.querySelector("img")?.remove();
    press("#schedule-confirm");
    expect(page.body.querySelectorAll("img")).toHaveLength(0);
  });

  it("adds nothing once the extension is no longer active", async () => {
    const page = await open({ active: () => false });
    page.send.click();
    expect(page.body.querySelectorAll("img")).toHaveLength(0);
  });

  it("adds it at Ctrl+Enter pressed in another field of the window", async () => {
    const page = await open();
    const subject = document.createElement("input");
    page.root.appendChild(subject);
    subject.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Enter",
        ctrlKey: true,
        bubbles: true,
      }),
    );
    expect(page.body.querySelectorAll("img")).toHaveLength(1);
  });

  it.each([
    "Enter",
    " ",
  ])("adds it at %j on the focused Send button", async (key) => {
    const page = await open();
    page.send.dispatchEvent(
      new KeyboardEvent("keydown", { key, bubbles: true }),
    );
    page.send.click();
    expect(page.body.querySelectorAll("img")).toHaveLength(1);
  });

  it("tries again for a window that opened before the mailbox address was known", async () => {
    const page = await open({ mailbox: null });
    expect(requestAddress).not.toHaveBeenCalled();

    document.title = "Inbox - person@example.com - Gmail";
    document.body.appendChild(document.createElement("span"));
    await flush();
    expect(requestAddress).toHaveBeenCalledWith("person@example.com");
    page.send.click();
    expect(page.body.querySelectorAll("img")).toHaveLength(1);
  });

  it("sends the worker the address of the open mailbox and nothing else", async () => {
    await open();
    expect(requestAddress).toHaveBeenCalledTimes(1);
    expect(requestAddress).toHaveBeenCalledWith("person@example.com");
  });

  it("asks for nothing when the mailbox address cannot be read", async () => {
    await open({ mailbox: null });
    expect(requestAddress).not.toHaveBeenCalled();
  });
});

async function open({
  mailbox,
  richText,
  trusted = true,
  active = () => true,
}: {
  mailbox?: string | null;
  richText?: boolean;
  trusted?: boolean;
  active?: () => boolean;
} = {}) {
  const page = buildGmailPage({ mailbox, richText });
  stop = startComposeWatcher({
    document,
    origin: ORIGIN,
    requestAddress,
    isTrusted: () => trusted,
    isActive: active,
  });
  await flush();
  return page;
}

async function flush() {
  await new Promise((resolve) => setTimeout(resolve, 50));
}

describe("pop-out window", () => {
  it("asks with a null mailbox where the page does not say it", async () => {
    buildGmailPage({ mailbox: null });
    stop = startComposeWatcher({
      document,
      origin: ORIGIN,
      requestAddress,
      popOut: true,
      isTrusted: () => true,
    });
    await flush();
    expect(requestAddress).toHaveBeenCalledWith(null);
  });
});

describe("pop-out window, no answer yet", () => {
  beforeEach(() =>
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }),
  );
  afterEach(() => vi.useRealTimers());

  it("asks again every half second, five times at most, and then stops", async () => {
    requestAddress.mockResolvedValue({ address: null, retry: true });
    buildGmailPage({ mailbox: null });
    stop = startComposeWatcher({
      document,
      origin: ORIGIN,
      requestAddress,
      popOut: true,
      isTrusted: () => true,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(requestAddress).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(499);
    expect(requestAddress).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(requestAddress).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(requestAddress).toHaveBeenCalledTimes(5);
    expect(requestAddress).toHaveBeenLastCalledWith(null);
  });

  it("does not ask again when the server said no", async () => {
    requestAddress.mockResolvedValue({ address: null });
    buildGmailPage({ mailbox: null });
    stop = startComposeWatcher({
      document,
      origin: ORIGIN,
      requestAddress,
      popOut: true,
      isTrusted: () => true,
    });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(requestAddress).toHaveBeenCalledTimes(1);
  });

  it("asks nothing more after it was stopped", async () => {
    requestAddress.mockResolvedValue({ address: null, retry: true });
    buildGmailPage({ mailbox: null });
    stop = startComposeWatcher({
      document,
      origin: ORIGIN,
      requestAddress,
      popOut: true,
      isTrusted: () => true,
    });
    stop();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(requestAddress).toHaveBeenCalledTimes(1);
  });

  it("never reads the page title for its mailbox", async () => {
    buildGmailPage({ mailbox: "someone@example.net" });
    stop = startComposeWatcher({
      document,
      origin: ORIGIN,
      requestAddress,
      popOut: true,
      isTrusted: () => true,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(requestAddress).toHaveBeenCalledWith(null);
    expect(requestAddress).not.toHaveBeenCalledWith("someone@example.net");
  });
});
