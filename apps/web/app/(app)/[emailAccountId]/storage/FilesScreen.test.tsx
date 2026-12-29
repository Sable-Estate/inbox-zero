// @vitest-environment jsdom

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { SWRConfig } from "swr";
import { NuqsTestingAdapter } from "nuqs/adapters/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StorageFileItem } from "./file-list";

const mocks = vi.hoisted(() => ({
  fetch: vi.fn(),
  isPhone: { value: false },
  actionOpts: null as null | {
    onSuccess: (arg: { data: unknown }) => void;
    onError: (arg: { error: unknown }) => void;
  },
  actionExecute: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
}));

vi.mock("@/utils/actions/projects", () => ({
  addToProjectAction: {},
  createProjectAction: {},
}));
vi.mock("@/components/tags/PlaceSuggestions", () => ({
  PlaceSuggestions: () => null,
}));
const tagMenu = vi.hoisted(() => ({
  value: {
    loaded: true,
    enabled: false,
    tags: [] as { id: string }[],
    mailAfter: {},
  },
}));
vi.mock("@/components/tags/tag-actions", () => ({
  acceptOrRefuse: vi.fn(),
}));
vi.mock("@/components/tags/use-tags", () => ({
  TAGS_CHANGED_EVENT: "raven:tags-changed",
  withNames: (tags: unknown[]) => tags,
  useTagMenu: () => tagMenu.value,
  usePlaceTags: () => undefined,
}));
vi.mock("@/providers/EmailAccountProvider", () => ({
  useAccount: () => ({
    emailAccountId: "acc_1",
    userEmail: "me@example.com",
    provider: "google",
  }),
}));
vi.mock("./use-is-phone", () => ({
  useIsPhone: () => mocks.isPhone.value,
}));
vi.mock("next-safe-action/hooks", () => ({
  useAction: (
    _action: unknown,
    opts: {
      onSuccess: (arg: { data: unknown }) => void;
      onError: (arg: { error: unknown }) => void;
    },
  ) => {
    mocks.actionOpts = opts;
    return { execute: mocks.actionExecute, isExecuting: false };
  },
}));
vi.mock("@/utils/actions/storage", () => ({
  syncStorageAction: { bind: () => vi.fn() },
  disconnectStorageAction: { bind: () => vi.fn() },
}));
vi.mock("@/components/Toast", () => ({
  toastSuccess: mocks.toastSuccess,
  toastError: mocks.toastError,
}));
vi.mock("@/utils/error", () => ({
  captureException: vi.fn(),
  getActionErrorMessage: vi.fn(() => "Something went wrong"),
}));
vi.mock("@/utils/redirect", () => ({ redirectToSafeUrl: vi.fn() }));
vi.mock("@/components/LoadingContent", () => ({
  LoadingContent: ({
    children,
    loading,
  }: {
    children: unknown;
    loading: boolean;
  }) => (loading ? null : children),
}));

import { FilesScreen } from "./FilesScreen";

let net: {
  files: { files: StorageFileItem[]; nextCursor?: string; sources: string[] };
  message: unknown;
  connections: unknown;
  spaces: unknown;
};

function file(
  id: string,
  fileId: string,
  overrides: Partial<StorageFileItem> = {},
): StorageFileItem {
  return {
    id,
    emailAccountId: "acc_1",
    name: `${fileId}.pdf`,
    source: "google",
    sourceLabel: "Google Drive",
    spaceId: null,
    spaceName: null,
    openUrl: `https://drive.google.com/file/d/${fileId}/view`,
    mimeType: "application/pdf",
    folder: "/Contracts",
    sizeBytes: 2048,
    modifiedAt: new Date("2026-03-20T10:00:00.000Z"),
    link: `https://drive.google.com/file/d/${fileId}/view`,
    sourceMessageId: null,
    fileId,
    owner: null,
    sourceSenderName: null,
    ...overrides,
  };
}

function renderScreen(searchParams = "") {
  return render(
    <NuqsTestingAdapter searchParams={searchParams} hasMemory>
      <SWRConfig
        value={{
          fetcher: (url: string) => fetch(url).then((r) => r.json()),
          provider: () => new Map(),
          shouldRetryOnError: false,
        }}
      >
        <FilesScreen />
      </SWRConfig>
    </NuqsTestingAdapter>,
  );
}

beforeEach(() => {
  net = {
    files: { files: [file("row-a", "f1")], sources: ["google"] },
    message: null,
    spaces: {},
    connections: {
      connections: [],
      available: { dropbox: true, box: false },
    },
  };
  mocks.isPhone.value = false;
  mocks.fetch.mockImplementation(async (url: string) => {
    const target = String(url);
    if (target.includes("/api/user/storage/files"))
      return Response.json(net.files);
    if (target.includes("/api/user/storage/source-message"))
      return Response.json({ message: net.message });
    if (target.includes("/api/user/storage/connections"))
      return Response.json(net.connections);
    if (target.includes("/api/user/raven-drive/spaces"))
      return Response.json(net.spaces);
    return Response.json({});
  });
  vi.stubGlobal("fetch", mocks.fetch);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  mocks.actionOpts = null;
});

describe("FilesScreen list", () => {
  it("restores the drive, type and words from the address", async () => {
    renderScreen("?drive=google&type=pdf&q=lease");
    await waitFor(() => {
      expect(mocks.fetch).toHaveBeenCalledWith(
        expect.stringContaining("scope=all"),
      );
    });
    const url = mocks.fetch.mock.calls
      .map((call) => String(call[0]))
      .find((target) => target.includes("/api/user/storage/files"));
    expect(url).toContain("source=google");
    expect(url).toContain("type=pdf");
    expect(url).toContain("query=lease");
    expect(screen.getByPlaceholderText("Find a file")).toHaveProperty(
      "value",
      "lease",
    );
  });

  it("lists files from two of the person's mailboxes together", async () => {
    net.files = {
      files: [
        file("row-a", "f1", { emailAccountId: "acc_1", name: "Work.pdf" }),
        file("row-b", "f2", { emailAccountId: "acc_2", name: "Home.pdf" }),
      ],
      sources: ["google"],
    };
    renderScreen();
    await waitFor(() => {
      expect(screen.getByText("Work.pdf")).toBeTruthy();
      expect(screen.getByText("Home.pdf")).toBeTruthy();
    });
  });

  it("shows a file reached through two mailboxes once", async () => {
    net.files = {
      files: [
        file("row-a", "f1", { emailAccountId: "acc_1", name: "Shared.pdf" }),
        file("row-b", "f1", { emailAccountId: "acc_2", name: "Shared.pdf" }),
      ],
      sources: ["google"],
    };
    renderScreen();
    await waitFor(() => {
      expect(screen.getAllByText("Shared.pdf")).toHaveLength(1);
    });
  });

  it("names a failing drive with a Try again action", async () => {
    renderScreen();
    await waitFor(() => {
      expect(screen.getByText("f1.pdf")).toBeTruthy();
    });
    act(() => {
      mocks.actionOpts?.onSuccess({
        data: {
          outcomes: [{ source: "google", outcome: { status: "error" } }],
        },
      });
    });
    const note = await screen.findByRole("status");
    expect(within(note).getByText(/Google Drive/)).toBeTruthy();
    expect(
      within(note).getByRole("button", { name: "Try again" }),
    ).toBeTruthy();
  });

  it("names each drive kind once when two mailboxes' drives of one kind fail", async () => {
    renderScreen();
    await waitFor(() => {
      expect(screen.getByText("f1.pdf")).toBeTruthy();
    });
    act(() => {
      mocks.actionOpts?.onSuccess({
        data: {
          outcomes: [
            { source: "google", outcome: { status: "error" } },
            { source: "google", outcome: { status: "error" } },
          ],
        },
      });
    });
    const note = await screen.findByRole("status");
    expect(note.textContent).toContain("Google Drive couldn't be updated.");
    expect(note.textContent).not.toContain("Google Drive, Google Drive");
  });

  it.each([
    ["setting_up", true],
    ["not_linked", true],
    ["unavailable", false],
  ])("the drive menu has a Raven Drive entry for %s: %s", async (availability, shown) => {
    net.spaces = { availability, spaces: [] };
    renderScreen();
    await screen.findByText("f1.pdf");
    await waitFor(() =>
      expect(
        mocks.fetch.mock.calls.some(([url]) =>
          String(url).includes("/api/user/raven-drive/spaces"),
        ),
      ).toBe(true),
    );
    await act(async () => {});
    fireEvent.keyDown(screen.getByRole("button", { name: "All files" }), {
      key: "ArrowDown",
    });
    await screen.findByRole("menuitem", { name: "All files" });
    expect(
      Boolean(screen.queryByRole("menuitem", { name: "Raven Drive" })),
    ).toBe(shown);
  });

  it("does not ask to connect a drive when the Raven Drive filter has nothing", async () => {
    net.files = { files: [], sources: [] };
    renderScreen("?drive=raven_drive");
    await waitFor(() => {
      expect(screen.getByText("No files here yet.")).toBeTruthy();
    });
    expect(screen.queryByText(/Connect a drive/)).toBeNull();
  });

  it("says No files match, and never Connect a drive, for a search word under the Raven Drive filter", async () => {
    for (const sources of [[], ["google"]]) {
      net.files = { files: [], sources };
      const view = renderScreen("?drive=raven_drive&q=lease");
      await waitFor(() => {
        expect(screen.getByText("No files match.")).toBeTruthy();
      });
      expect(screen.queryByText(/Connect a drive/)).toBeNull();
      expect(screen.queryByText("No files here yet.")).toBeNull();
      view.unmount();
    }
  });

  it("says Nothing matches, not Connect a drive, for a tag under the Raven Drive filter", async () => {
    tagMenu.value = {
      loaded: true,
      enabled: true,
      tags: [{ id: "t1" }],
      mailAfter: {},
    };
    try {
      net.files = { files: [], sources: [] };
      renderScreen("?drive=raven_drive&tag=t1&q=lease");
      await waitFor(() => {
        expect(screen.getByText("Nothing matches")).toBeTruthy();
      });
      expect(screen.queryByText(/Connect a drive/)).toBeNull();
    } finally {
      tagMenu.value = { loaded: true, enabled: false, tags: [], mailAfter: {} };
    }
  });

  it("says No files here yet under a drive filter that is empty while another drive has files", async () => {
    net.files = { files: [], sources: ["google"] };
    renderScreen("?drive=raven_drive");
    await waitFor(() => {
      expect(screen.getByText("No files here yet.")).toBeTruthy();
    });
  });

  it("invites connecting a drive when none has files", async () => {
    net.files = { files: [], sources: [] };
    renderScreen();
    await waitFor(() => {
      expect(screen.getByText(/No files yet/)).toBeTruthy();
    });
    expect(
      screen.getByRole("button", { name: /Connect Dropbox/ }),
    ).toBeTruthy();
  });
});

describe("FilesScreen open file", () => {
  it("opens a file and shows Came with for an email-sourced file", async () => {
    net.files = {
      files: [file("row-a", "f1", { sourceMessageId: "msg-1" })],
      sources: ["google"],
    };
    net.message = {
      sender: "Tom Reyes",
      senderEmail: "tom@example.com",
      date: "2026-03-10T10:00:00.000Z",
      threadId: "thread-1",
      messageId: "msg-1",
      emailAccountId: "acc_1",
      mailbox: "Work",
      mailboxEmail: "me@example.com",
    };
    renderScreen();
    fireEvent.click(await screen.findByText("f1.pdf"));
    await waitFor(() => {
      expect(screen.getByText("Came with")).toBeTruthy();
      expect(screen.getByText("Tom Reyes")).toBeTruthy();
    });
    const link = screen.getByRole("link", { name: /Tom Reyes/ });
    expect(link.getAttribute("href")).toContain("/acc_1/mail");
    expect(link.getAttribute("href")).toContain("thread-id=thread-1");
  });

  it("does not show Came with when the message row is not found", async () => {
    net.files = {
      files: [file("row-a", "f1", { sourceMessageId: "msg-1" })],
      sources: ["google"],
    };
    net.message = null;
    renderScreen();
    fireEvent.click(await screen.findByText("f1.pdf"));
    await waitFor(() => {
      expect(mocks.fetch).toHaveBeenCalledWith(
        expect.stringContaining("/api/user/storage/source-message"),
      );
    });
    expect(screen.queryByText("Came with")).toBeNull();
  });

  it("does not show Came with for a file that did not come with an email", async () => {
    net.files = {
      files: [file("row-a", "f1", { sourceMessageId: null })],
      sources: ["google"],
    };
    renderScreen();
    fireEvent.click(await screen.findByText("f1.pdf"));
    await screen.findByRole("link", { name: /Open/ });
    expect(screen.queryByText("Came with")).toBeNull();
  });

  it("shows a reason instead of Open when the file has no link", async () => {
    net.files = {
      files: [file("row-a", "f1", { link: null, openUrl: null })],
      sources: ["google"],
    };
    renderScreen();
    fireEvent.click(await screen.findByText("f1.pdf"));
    await waitFor(() => {
      expect(screen.getByText("This file has no link to open.")).toBeTruthy();
    });
    expect(screen.queryByRole("link", { name: /Open/ })).toBeNull();
  });

  it("opens the file's own link in a new tab", async () => {
    renderScreen();
    fireEvent.click(await screen.findByText("f1.pdf"));
    const open = await screen.findByRole("link", { name: /Open/ });
    expect(open.getAttribute("href")).toBe(
      "https://drive.google.com/file/d/f1/view",
    );
    expect(open.getAttribute("target")).toBe("_blank");
  });
});

describe("FilesScreen phone", () => {
  it("shows the list first, opens full width with Back, and returns", async () => {
    mocks.isPhone.value = true;
    renderScreen();
    await screen.findByText("f1.pdf");
    expect(screen.queryByRole("button", { name: "Back" })).toBeNull();

    fireEvent.click(screen.getByText("f1.pdf"));
    const back = await screen.findByRole("button", { name: "Back" });
    expect(screen.queryByTestId("files-list")).toBeNull();

    fireEvent.click(back);
    await waitFor(() => {
      expect(screen.getByTestId("files-list")).toBeTruthy();
    });
  });
});

describe("FilesScreen keyboard", () => {
  it("moves with arrows, opens with Enter and goes back with Esc", async () => {
    net.files = {
      files: [
        file("row-a", "f1", { name: "First.pdf" }),
        file("row-b", "f2", { name: "Second.pdf" }),
      ],
      sources: ["google"],
    };
    renderScreen();
    await screen.findByText("First.pdf");
    const list = screen.getByTestId("files-list");

    fireEvent.keyDown(list, { key: "ArrowDown" });
    fireEvent.keyDown(list, { key: "Enter" });
    await waitFor(() => {
      expect(screen.getByRole("link", { name: /Open/ })).toBeTruthy();
    });
    expect(screen.getByText("Second.pdf", { selector: "h2" })).toBeTruthy();

    fireEvent.keyDown(list, { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByRole("link", { name: /Open/ })).toBeNull();
    });
  });
});
