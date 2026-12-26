import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMailboxMemory, requestPictureAddress } from "./address";

const ORIGIN = "https://app.example.com";
const ADDRESS = `${ORIGIN}/t/abcdefghijklmnopqrstuvwxyz012345`;

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("requestPictureAddress", () => {
  it("asks with the session cookie and only the mailbox address in the body", async () => {
    const fetchFn = vi.fn(async () => new Response(ADDRESS, { status: 200 }));
    const answer = await ask(fetchFn);

    expect(answer).toBe(ADDRESS);
    expect(fetchFn).toHaveBeenCalledWith(
      `${ORIGIN}/api/mail-add-ins/gmail/token`,
      expect.objectContaining({
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ emailAddress: "person@example.com" }),
      }),
    );
  });

  it.each([
    [
      "nobody is signed in or the mailbox is not theirs",
      async () => new Response(null, { status: 204 }),
    ],
    ["the server answers 500", async () => new Response("x", { status: 500 })],
    ["the server is down", () => Promise.reject(new TypeError("fetch failed"))],
    [
      "the answer is another origin",
      async () =>
        new Response(
          "https://elsewhere.example.net/t/abcdefghijklmnopqrstuvwxyz012345",
          { status: 200 },
        ),
    ],
    [
      "the answer is not an address",
      async () => new Response("<html>", { status: 200 }),
    ],
  ])("answers nothing when %s", async (_name, answer) => {
    expect(await ask(vi.fn(answer))).toBeNull();
  });

  it("gives up within 3.5 seconds on a server that takes 10", async () => {
    const fetchFn = vi.fn(
      (_url: string, init?: { signal?: AbortSignal }) =>
        new Promise<Response>((resolve, reject) => {
          const timer = setTimeout(
            () => resolve(new Response(ADDRESS, { status: 200 })),
            10_000,
          );
          init?.signal?.addEventListener("abort", () => {
            clearTimeout(timer);
            reject(new Error("aborted"));
          });
        }),
    );
    let result: string | null | undefined;
    ask(fetchFn).then((value) => {
      result = value;
    });
    await vi.advanceTimersByTimeAsync(3500);
    expect(result).toBeNull();
  });
});

function ask(fetchFn: unknown) {
  return requestPictureAddress({
    origin: ORIGIN,
    mailbox: "person@example.com",
    fetchFn: fetchFn as typeof fetch,
  });
}

describe("createMailboxMemory", () => {
  it("gives a pop-out window the mailbox its account number is known by", () => {
    const mailboxFor = createMailboxMemory();
    mailboxFor({ mailbox: "person@example.com", account: "1", popOut: false });
    expect(mailboxFor({ mailbox: null, account: "1", popOut: true })).toBe(
      "person@example.com",
    );
  });

  it("gives nothing for an account number it does not know", () => {
    const mailboxFor = createMailboxMemory();
    mailboxFor({ mailbox: "person@example.com", account: "1", popOut: false });
    expect(
      mailboxFor({ mailbox: null, account: "2", popOut: true }),
    ).toBeNull();
    expect(
      mailboxFor({ mailbox: null, account: null, popOut: true }),
    ).toBeNull();
  });

  it("never lets a pop-out window set or change the mailbox", () => {
    const mailboxFor = createMailboxMemory();
    mailboxFor({ mailbox: "person@example.com", account: "1", popOut: false });
    expect(
      mailboxFor({
        mailbox: "someone@example.net",
        account: "1",
        popOut: true,
      }),
    ).toBe("person@example.com");
    expect(
      mailboxFor({
        mailbox: "someone@example.net",
        account: "2",
        popOut: true,
      }),
    ).toBeNull();
  });

  it("lets a main page replace the entry of its account number", () => {
    const mailboxFor = createMailboxMemory();
    mailboxFor({ mailbox: "person@example.com", account: "1", popOut: false });
    mailboxFor({ mailbox: "other@example.com", account: "1", popOut: false });
    expect(mailboxFor({ mailbox: null, account: "1", popOut: true })).toBe(
      "other@example.com",
    );
  });

  it("gives a pop-out window nothing once the entry is older than two minutes", () => {
    const mailboxFor = createMailboxMemory();
    mailboxFor(
      { mailbox: "person@example.com", account: "1", popOut: false },
      1000,
    );
    const popOut = { mailbox: null, account: "1", popOut: true };
    expect(mailboxFor(popOut, 1000 + 120_000)).toBe("person@example.com");
    expect(mailboxFor(popOut, 1000 + 120_001)).toBeNull();
  });

  it("renews the entry when a main page reports the mailbox again", () => {
    const mailboxFor = createMailboxMemory();
    const main = { mailbox: "person@example.com", account: "1", popOut: false };
    mailboxFor(main, 0);
    mailboxFor(main, 100_000);
    expect(
      mailboxFor({ mailbox: null, account: "1", popOut: true }, 200_000),
    ).toBe("person@example.com");
  });
});
