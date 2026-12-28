/** @vitest-environment jsdom */

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { useState } from "react";
import { toast } from "sonner";
import { SWRConfig } from "swr";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const server = vi.hoisted(() => ({
  deleteOutput: vi.fn(),
  restoreOutput: vi.fn(),
  push: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: server.push }),
}));
vi.mock("@/providers/EmailAccountProvider", () => ({
  useAccount: () => ({ emailAccountId: "account-1" }),
}));
vi.mock("@/utils/actions/outputs", () => ({
  deleteOutputAction: (_emailAccountId: string, input: { outputId: string }) =>
    server.deleteOutput(input),
  restoreOutputAction: (_emailAccountId: string, input: { outputId: string }) =>
    server.restoreOutput(input),
}));
vi.mock("@/components/outputs/saved-output-text", () => ({
  SavedOutputText: ({ text }: { text: string }) => <div>{text}</div>,
}));
vi.mock("@/utils/actions/email-account-cookie", () => ({}));

import { createPendingTimers } from "@/__tests__/helpers/pending-timers";
import { Toaster } from "@/components/Toast";
import { OutputsList } from "../OutputsList";
import { OutputDetail } from "./OutputDetail";

const baseOutput = {
  id: "out_1",
  title: "Harbor lease: what is still open",
  text: "Two points are open: notice period and the roof.",
  appName: null as string | null,
  madeAt: "2026-12-20T10:00:00.000Z",
  sources: [
    {
      id: "src_1",
      kind: "EMAIL",
      emailAccountId: "account-1",
      messageId: "msg_1",
      threadId: "thread_1",
      conversationId: null,
      fileId: null,
      title: "Harbor lease: draft 3 attached",
      link: "/account-1/mail?thread-id=thread_1",
      available: true,
    },
    { kind: "FILE", available: false },
  ],
};

let output = baseOutput;
let isDeleted = false;
let listSourceCount = 2;

const timers = createPendingTimers();

beforeEach(() => {
  timers.startTest();
  output = baseOutput;
  isDeleted = false;
  listSourceCount = 2;
  server.deleteOutput.mockImplementation(async () => {
    isDeleted = true;
    return {};
  });
  server.restoreOutput.mockImplementation(async () => {
    isDeleted = false;
    return {};
  });
});

afterEach(() => {
  toast.dismiss();
  cleanup();
  // The notice's own timer would fire after the window is gone. SWR sets timers
  // of its own, so clear them instead of waiting for none.
  timers.clearAll();
  timers.endTest();
  vi.clearAllMocks();
});

afterAll(async () => {
  try {
    // Longer than the notice's 200 ms unmount delay in sonner.
    await timers.settle(500);
    const left = timers.stacks();
    expect(timers.lateCalls, left).toBe(0);
    timers.clearAll();
  } finally {
    timers.stop();
  }
});

describe("OutputDetail", () => {
  it("renders the title, text and sources, with an unavailable one marked", async () => {
    renderScreens("detail");

    expect(await screen.findByText(baseOutput.title)).toBeTruthy();
    expect(screen.getByText(baseOutput.text)).toBeTruthy();
    expect(screen.getByText(/From the assistant/)).toBeTruthy();
    expect(screen.getByText("Harbor lease: draft 3 attached")).toBeTruthy();
    expect(screen.getByText("No longer available")).toBeTruthy();
  });

  it("shows no Sources heading when the output has no source", async () => {
    output = { ...baseOutput, sources: [] };
    renderScreens("detail");
    await screen.findByText(baseOutput.title);
    expect(screen.queryByText("Sources")).toBeNull();
  });

  it("shows the time in the same way as the workflow page", async () => {
    renderScreens("detail");
    await screen.findByText(baseOutput.title);
    const expected = new Intl.DateTimeFormat("en", {
      dateStyle: "medium",
      timeStyle: "short",
    }).format(new Date(baseOutput.madeAt));
    expect(screen.getByText(new RegExp(expected))).toBeTruthy();
  });

  it("does not say 0 sources in the list", async () => {
    listSourceCount = 0;
    renderScreens("list");
    fireEvent.click(await screen.findByText("Show more"));
    await screen.findByText(baseOutput.title);
    expect(screen.queryByText(/0 sources/)).toBeNull();
  });

  it("shows From <app> for an output saved by an AI app", async () => {
    output = { ...baseOutput, appName: "Acme Bot" };
    renderScreens("detail");

    expect(await screen.findByText(/From Acme Bot/)).toBeTruthy();
  });

  it("Delete, Undo: the output is in the list again without a reload", async () => {
    renderScreens("list");
    // The second page is open too: the output stands on it.
    fireEvent.click(await screen.findByText("Show more"));
    await screen.findByText(baseOutput.title);

    act(() => openScreen("detail"));
    fireEvent.click(await screen.findByText("Delete"));

    await screen.findByText("Newer answer");
    await waitFor(() =>
      expect(screen.queryByText(baseOutput.title)).toBeNull(),
    );
    expect(server.deleteOutput).toHaveBeenCalledWith({ outputId: "out_1" });
    expect(server.push).toHaveBeenCalledWith("/account-1/outputs");

    fireEvent.click(await screen.findByText("Undo"));

    expect(await screen.findByText(baseOutput.title)).toBeTruthy();
    expect(server.restoreOutput).toHaveBeenCalledWith({ outputId: "out_1" });
  });

  it.each([
    [
      "refused",
      async () => ({ serverError: "Output not found." }),
      "Output not found.",
    ],
    [
      "not reached",
      async () => {
        throw new Error("Failed to fetch");
      },
      "Couldn't restore",
    ],
  ])("a failed Undo tells the person (%s)", async (_name, restore, message) => {
    server.restoreOutput.mockImplementation(restore);
    renderScreens("detail");
    fireEvent.click(await screen.findByText("Delete"));
    await screen.findByText("Newer answer");

    fireEvent.click(await screen.findByText("Undo"));

    expect(await screen.findByText(message)).toBeTruthy();
    expect(screen.queryByText(baseOutput.title)).toBeNull();
  });

  it("up to 820 px every button and link is full width and at least 44 px high", async () => {
    renderScreens("detail");
    await screen.findByText("Copy");
    const onDetail = [
      "Back",
      "Copy",
      "Delete",
      "Harbor lease: draft 3 attached",
    ];
    for (const name of onDetail) expectPhoneSize(screen.getByText(name));

    act(() => openScreen("list"));
    expectPhoneSize(await screen.findByText("Show more"));
  });

  it("copies the text to the clipboard", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.assign(navigator, { clipboard: { writeText } });
    renderScreens("detail");

    fireEvent.click(await screen.findByText("Copy"));

    expect(await screen.findByText("Copied to clipboard")).toBeTruthy();
    expect(writeText).toHaveBeenCalledWith(baseOutput.text);
  });
});

let openScreen: (name: "list" | "detail") => void;

function Screens({ first }: { first: "list" | "detail" }) {
  const [name, setName] = useState(first);
  openScreen = setName;
  return name === "list" ? <OutputsList /> : <OutputDetail outputId="out_1" />;
}

/** Both screens over one cache of their own, as in the app. */
function renderScreens(first: "list" | "detail") {
  server.push.mockImplementation(() => openScreen("list"));
  const cache = new Map();
  render(
    <SWRConfig
      value={{
        provider: () => cache,
        fetcher: async (url: string) => respond(url),
      }}
    >
      <Toaster />
      <Screens first={first} />
    </SWRConfig>,
  );
}

function expectPhoneSize(label: HTMLElement) {
  const classes = label.closest("a, button")?.className.split(" ");
  expect(classes).toContain("max-[820px]:w-full");
  expect(classes).toContain("max-[820px]:min-h-11");
}

function respond(url: string) {
  if (url === "/api/user/outputs") {
    return { outputs: [listItem("out_0", "Newer answer")], nextCursor: "next" };
  }
  if (url === "/api/user/outputs?cursor=next") {
    return {
      outputs: isDeleted ? [] : [listItem(output.id, output.title)],
      nextCursor: null,
    };
  }
  if (url === "/api/user/outputs/out_1" && !isDeleted) return output;
  throw new Error("Output not found.");
}

function listItem(id: string, title: string) {
  return {
    id,
    title,
    appName: null,
    madeAt: baseOutput.madeAt,
    sourceCount: listSourceCount,
  };
}
