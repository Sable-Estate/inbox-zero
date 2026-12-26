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
let requestAddress: Mock<(mailbox: string) => Promise<string | null>>;

beforeEach(() => {
  requestAddress = vi.fn(async (_mailbox: string) => ADDRESS as string | null);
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
    page.body.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    document.querySelector<HTMLElement>('[role="menuitem"]')?.click();
    expect(page.body.querySelectorAll("img")).toHaveLength(1);
  });

  it("does not add it when only the send options are opened", async () => {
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
    let answer: (value: string) => void = () => {};
    requestAddress.mockReturnValue(
      new Promise<string>((resolve) => {
        answer = resolve;
      }),
    );
    const page = await open();
    page.send.click();
    answer(ADDRESS);
    await flush();
    expect(page.body.querySelectorAll("img")).toHaveLength(0);
  });

  it.each([
    ["the server is down", () => Promise.reject(new Error("down"))],
    ["nobody is signed in", async () => null],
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
    requestAddress.mockResolvedValue(ADDRESS);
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
    requestAddress.mockResolvedValue(
      "https://elsewhere.example.net/t/abcdefghijklmnopqrstuvwxyz012345",
    );
    const page = await open();
    page.send.click();
    expect(page.body.querySelectorAll("img")).toHaveLength(0);
  });

  it("puts the picture only in the window that is sent, also next to a plain-text one", async () => {
    const plain = buildGmailPage({ richText: false });
    const rich = addCompose();
    stop = startComposeWatcher({ document, origin: ORIGIN, requestAddress });
    await flush();

    plain.send.click();
    expect(rich.body.querySelectorAll("img")).toHaveLength(0);

    rich.send.click();
    expect(rich.body.querySelectorAll("img")).toHaveLength(1);
  });

  it("puts a scheduled send into the window last used, also after typing elsewhere in it", async () => {
    const first = await open();
    const second = addCompose();
    await flush();
    const subject = document.createElement("input");
    second.root.appendChild(subject);

    first.body.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    subject.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    document.querySelector<HTMLElement>('[role="menuitem"]')?.click();

    expect(first.body.querySelectorAll("img")).toHaveLength(0);
    expect(second.body.querySelectorAll("img")).toHaveLength(1);
  });

  it("adds nothing for a schedule choice when it is unclear which of two windows is meant", async () => {
    const first = await open();
    const second = addCompose();
    await flush();
    document.querySelector<HTMLElement>('[role="menuitem"]')?.click();
    expect(first.body.querySelectorAll("img")).toHaveLength(0);
    expect(second.body.querySelectorAll("img")).toHaveLength(0);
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
}: {
  mailbox?: string | null;
  richText?: boolean;
} = {}) {
  const page = buildGmailPage({ mailbox, richText });
  stop = startComposeWatcher({ document, origin: ORIGIN, requestAddress });
  await flush();
  return page;
}

async function flush() {
  await new Promise((resolve) => setTimeout(resolve, 0));
}
