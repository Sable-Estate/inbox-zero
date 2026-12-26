import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { addCompose } from "./gmail-page.test-helper";

const ORIGIN = "https://app.example.com";
const TOKEN = `${ORIGIN}/t/abcdefghijklmnopqrstuvwxyz012345`;

const stops: Array<() => void> = [];
vi.mock("./compose", async (importOriginal) => {
  const original = await importOriginal<typeof import("./compose")>();
  return {
    ...original,
    startComposeWatcher: (
      ...args: Parameters<typeof original.startComposeWatcher>
    ) => {
      const stop = original.startComposeWatcher(...args);
      stops.push(stop);
      return stop;
    },
  };
});

let listener: (
  message: unknown,
  sender: { id?: string; url?: string },
  sendResponse: (response: unknown) => void,
) => boolean | undefined;
let asked: string[];

beforeEach(async () => {
  asked = [];
  vi.stubGlobal("__RAVEN_ORIGIN__", ORIGIN);
  vi.stubGlobal("fetch", async (_url: string, init: { body: string }) => {
    asked.push(JSON.parse(init.body).emailAddress);
    return new Response(TOKEN, { status: 200 });
  });
  vi.stubGlobal("chrome", {
    runtime: {
      id: "ext",
      onMessage: {
        addListener: (fn: typeof listener) => {
          listener = fn;
        },
      },
      sendMessage: (message: unknown) =>
        new Promise((resolve) =>
          listener(
            message,
            { id: "ext", url: "https://mail.google.com/mail/" },
            resolve,
          ),
        ),
    },
  });
  vi.resetModules();
  await import("./background");
});

afterEach(() => {
  for (const stop of stops.splice(0)) stop();
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

describe("content and background script together", () => {
  it("never takes the mailbox from a pop-out window whose title is a mail subject", async () => {
    await openPage("/mail/u/1/", "Inbox - person@example.com - Gmail");
    expect(asked).toEqual(["person@example.com"]);

    await openPage(
      "/mail/u/1/?view=btop",
      "Offer - someone@example.net - Gmail",
    );
    expect(asked).toEqual(["person@example.com", "person@example.com"]);
  });

  it("gives a pop-out window nothing for an account number no main page has reported", async () => {
    await openPage(
      "/mail/u/2/?view=btop",
      "Offer - someone@example.net - Gmail",
    );
    expect(asked).toEqual([]);
  });

  it("does not read the title of a pop-out window without an account number", async () => {
    await openPage("/mail/?view=btop", "Offer - someone@example.net - Gmail");
    expect(asked).toEqual([]);
  });

  it("lets a main page that reports a mailbox for the account number replace the entry", async () => {
    await openPage("/mail/u/1/", "Inbox - person@example.com - Gmail");
    await openPage("/mail/u/1/", "Inbox - other@example.com - Gmail");
    await openPage(
      "/mail/u/1/?view=btop",
      "Offer - someone@example.net - Gmail",
    );
    expect(asked.at(-1)).toBe("other@example.com");
  });
});

describe("what the worker answers", () => {
  const ask = (message: Record<string, unknown>) =>
    chrome.runtime.sendMessage({ type: "address", popOut: true, ...message });

  it("says to ask again only while the mailbox is not known and there is an account number", async () => {
    expect(await ask({ mailbox: null, account: "2" })).toEqual({
      address: null,
      retry: true,
    });
    expect(await ask({ mailbox: null, account: null })).toEqual({
      address: null,
      retry: false,
    });
  });

  it("does not say to ask again when the server said no", async () => {
    await openPage("/mail/u/1/", "Inbox - person@example.com - Gmail");
    vi.stubGlobal("fetch", async () => new Response("no", { status: 403 }));
    expect(await ask({ mailbox: null, account: "1" })).toEqual({
      address: null,
    });
  });

  it("treats a window with its own view address as a pop-out, whatever its title says", async () => {
    await openPage("/mail/u/1/", "Inbox - person@example.com - Gmail");
    await openPage("/mail/u/1/?view=cm", "Offer - someone@example.net - Gmail");
    expect(asked).toEqual(["person@example.com", "person@example.com"]);
  });

  it("gives a pop-out nothing once the main page spoke more than two minutes ago", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      await openPage("/mail/u/1/", "Inbox - person@example.com - Gmail");
      vi.setSystemTime(Date.now() + 121_000);
      expect(await ask({ mailbox: null, account: "1" })).toEqual({
        address: null,
        retry: true,
      });
    } finally {
      vi.useRealTimers();
    }
  });
});

async function openPage(url: string, title: string) {
  for (const stop of stops.splice(0)) stop();
  document.body.innerHTML = "";
  history.replaceState(null, "", url);
  document.title = title;
  await import("./content");
  vi.resetModules();
  addCompose();
  await new Promise((resolve) => setTimeout(resolve, 50));
}
