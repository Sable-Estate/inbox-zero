import { readFileSync } from "node:fs";
import { runInThisContext } from "node:vm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const source = readFileSync(new URL("./commands.js", import.meta.url), "utf8");
const ORIGIN = "https://app.example.com";
const ADDRESS = `${ORIGIN}/t/abcdefghijklmnopqrstuvwxyz012345`;

type Handler = (event: { completed: () => void }) => void;

let handler: Handler;
let appended: (string | null)[];
let item: ReturnType<typeof makeItem>;
let completed: number;
let completedAt: number[];
let startedAt: number;
let fetchMock: ReturnType<typeof vi.fn>;
let getAccessToken: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.useFakeTimers();
  startedAt = Date.now();
  appended = [];
  completed = 0;
  completedAt = [];
  item = makeItem("html");
  fetchMock = vi.fn(async () => new Response(ADDRESS, { status: 200 }));
  getAccessToken = vi.fn(async () => "office-token");
  install();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("Outlook add-in script", () => {
  it("registers the picture for sending and completes the event", async () => {
    run();
    await vi.advanceTimersByTimeAsync(10);

    expect(appended[0]).toBeNull();
    expect(appended[1]).toBe(
      `<img src="${ADDRESS}" width="1" height="1" alt="">`,
    );
    expect(completed).toBe(1);
    expect(fetchMock).toHaveBeenCalledWith(
      `${ORIGIN}/api/mail-add-ins/outlook/token`,
      expect.objectContaining({
        method: "POST",
        headers: { Authorization: "Bearer office-token" },
      }),
    );
    expect(getAccessToken).toHaveBeenCalledWith({
      allowSignInPrompt: false,
      allowConsentPrompt: false,
      forMSGraphAccess: false,
    });
  });

  it("does nothing for plain-text mail", async () => {
    item = makeItem("text");
    install();
    run();
    await vi.advanceTimersByTimeAsync(10);

    expect(appended).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(completed).toBe(1);
  });

  it.each([
    ["the server is down", () => Promise.reject(new TypeError("fetch failed"))],
    ["the server answers 500", async () => new Response("x", { status: 500 })],
    [
      "the server answers nothing",
      async () => new Response(null, { status: 204 }),
    ],
    [
      "the answer is not our picture address",
      async () =>
        new Response("https://elsewhere.example.net/t/x", { status: 200 }),
    ],
  ])("sends without a picture when %s", async (_name, answer) => {
    fetchMock.mockImplementation(answer);
    run();
    await vi.advanceTimersByTimeAsync(10);

    expect(appended.filter((value) => value !== null)).toEqual([]);
    expect(completed).toBe(1);
  });

  it("sends without a picture when the person is not signed in", async () => {
    getAccessToken.mockRejectedValue({ code: 13_001 });
    run();
    await vi.advanceTimersByTimeAsync(10);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(appended.filter((value) => value !== null)).toEqual([]);
    expect(completed).toBe(1);
  });

  it("completes within 3.5 seconds when the server takes 10 seconds", async () => {
    fetchMock.mockImplementation(
      (_url: string, init?: { signal?: AbortSignal }) =>
        new Promise((resolve, reject) => {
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
    run();
    await vi.advanceTimersByTimeAsync(3500);

    expect(completed).toBe(1);
    expect(completedAt[0] - startedAt).toBeLessThanOrEqual(3500);

    await vi.advanceTimersByTimeAsync(10_000);
    expect(completed).toBe(1);
    expect(appended.filter((value) => value !== null)).toEqual([]);
  });

  it("completes even when Office never answers", async () => {
    item.body.getTypeAsync = () => {};
    run();
    await vi.advanceTimersByTimeAsync(3500);
    expect(completed).toBe(1);
  });

  it("never reads the body, subject or recipients", async () => {
    run();
    await vi.advanceTimersByTimeAsync(10);

    expect(item.body.getAsync).not.toHaveBeenCalled();
    expect(item.subjectRead).not.toHaveBeenCalled();
    expect(item.recipientsRead).not.toHaveBeenCalled();
    expect(source).not.toMatch(/getAsync|subject|recipients|getSelectedData/);
  });

  it("does not use the send event", () => {
    expect(source).not.toMatch(/OnMessageSend|onMessageSend/);
  });
});

function makeItem(type: "html" | "text") {
  const subjectRead = vi.fn();
  const recipientsRead = vi.fn();
  return {
    subjectRead,
    recipientsRead,
    get subject() {
      subjectRead();
      return "private";
    },
    get to() {
      recipientsRead();
      return [];
    },
    body: {
      getAsync: vi.fn(),
      getTypeAsync: (cb: (result: unknown) => void) =>
        cb({ status: "succeeded", value: type }),
      appendOnSendAsync: (
        data: string | null,
        _options: unknown,
        cb: (result: unknown) => void,
      ) => {
        appended.push(data);
        cb({ status: "succeeded" });
      },
    },
  };
}

function install() {
  vi.stubGlobal("RAVEN_ORIGIN", ORIGIN);
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("OfficeRuntime", { auth: { getAccessToken } });
  vi.stubGlobal("Office", {
    AsyncResultStatus: { Succeeded: "succeeded" },
    CoercionType: { Html: "html", Text: "text" },
    context: { mailbox: { item } },
    actions: {
      associate: (_name: string, fn: Handler) => {
        handler = fn;
      },
    },
  });
  runInThisContext(source);
}

function run() {
  handler({
    completed: () => {
      completed++;
      completedAt.push(Date.now());
    },
  });
}
