// @vitest-environment jsdom

import {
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

const mocks = vi.hoisted(() => ({
  isPhone: false,
  fetch: vi.fn(),
  remove: vi.fn(async (): Promise<{ data: unknown }> => ({ data: {} })),
  move: vi.fn(
    async (): Promise<{ data: unknown }> => ({
      data: { results: [] },
    }),
  ),
  restore: vi.fn(async (): Promise<{ data: unknown }> => ({ data: {} })),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
}));
vi.mock("@/components/Toast", () => ({
  toastSuccess: mocks.toastSuccess,
  toastError: mocks.toastError,
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn() }),
}));
vi.mock("@/utils/actions/email-account-cookie", () => ({}));
vi.mock("@/providers/EmailAccountProvider", () => ({
  useAccount: () => ({ emailAccountId: "mailbox-one" }),
}));
vi.mock("../use-is-phone", () => ({ useIsPhone: () => mocks.isPhone }));
vi.mock("@/components/email-list/AttachmentPreview", () => ({
  AttachmentPreviewProvider: ({ children }: { children: React.ReactNode }) =>
    children,
  useAttachmentPreview: () => vi.fn(),
}));
vi.mock("@/utils/actions/raven-drive", () => ({
  createRavenDriveFolderAction: async () => ({
    data: { folder: { id: "new-folder" } },
  }),
  deleteRavenDriveItemsAction: mocks.remove,
  moveRavenDriveItemsAction: mocks.move,
  renameRavenDriveItemAction: async () => ({ data: {} }),
  restoreRavenDriveItemAction: mocks.restore,
  shareRavenDriveItemAction: async () => ({ data: {} }),
  starRavenDriveItemAction: async () => ({ data: {} }),
  stopRavenDriveShareAction: async () => ({ data: {} }),
}));

import { RavenDriveScreen } from "./RavenDriveScreen";
import { formatWhen } from "../file-list";

const spaces = {
  availability: "ready",
  share: { defaultDate: "2027-01-02", maxDate: "2027-01-25" },
  spaces: [
    {
      id: "space-one",
      name: "My Raven Drive",
      kind: "own",
      emailAccountId: "mailbox-one",
      usedBytes: 10,
      totalBytes: 100,
      canShare: true,
    },
  ],
};
const files = {
  folderId: "root",
  nextMarker: null,
  path: [],
  items: [
    {
      id: "z-file",
      name: "Zed.html",
      kind: "file",
      size: 20,
      updatedAt: "2026-12-26T00:00:00Z",
    },
    { id: "folder-b", name: "Beta", kind: "folder" },
    { id: "folder-a", name: "Alpha", kind: "folder" },
  ],
};

beforeEach(() => {
  mocks.isPhone = false;
  mocks.fetch.mockClear();
  mocks.remove.mockClear();
  mocks.move.mockClear();
  mocks.restore.mockClear();
  mocks.toastSuccess.mockClear();
  mocks.toastError.mockClear();
  mocks.fetch.mockImplementation(async (url: string) => {
    const value = url.includes("/spaces")
      ? spaces
      : url.includes("/recycle-bin")
        ? { items: [] }
        : url.includes("metadata=1")
          ? { item: files.items[0] }
          : files;
    return new Response(JSON.stringify(value), { status: 200 });
  });
  vi.stubGlobal("fetch", mocks.fetch);
});

afterEach(cleanup);

function renderScreen(searchParams?: string) {
  return render(
    <SWRConfig value={{ dedupingInterval: 0, provider: () => new Map() }}>
      <NuqsTestingAdapter searchParams={searchParams} hasMemory>
        <RavenDriveScreen />
      </NuqsTestingAdapter>
    </SWRConfig>,
  );
}

describe("Raven Drive screen", () => {
  it("sorts folders before files and offers download only for HTML", async () => {
    renderScreen();
    await screen.findByText("Alpha");
    const rows = screen
      .getAllByRole("button", { name: /Alpha|Beta|Zed/ })
      .map((row) => row.textContent);
    expect(rows[0]).toContain("Alpha");
    expect(screen.queryByRole("button", { name: "Open" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Zed.html/ }));
    expect(
      (await screen.findByRole("link", { name: /Download/ })).getAttribute(
        "download",
      ),
    ).toBe("Zed.html");
    expect(screen.queryByRole("button", { name: "Open" })).toBeNull();
  });

  it("opens TIFF previews but does not offer preview above 50 MB", async () => {
    mocks.fetch.mockImplementation(async (url: string) => {
      if (url.includes("/spaces")) return Response.json(spaces);
      return Response.json({
        ...files,
        items: [
          { id: "image", name: "Scan.tiff", kind: "file", size: 20 },
          {
            id: "large",
            name: "Large.pdf",
            kind: "file",
            size: 51 * 1024 * 1024,
          },
          { id: "unknown", name: "Unknown.png", kind: "file" },
        ],
      });
    });
    renderScreen();
    fireEvent.click(await screen.findByRole("button", { name: /Scan.tiff/ }));
    expect(await screen.findByRole("button", { name: "Open" })).not.toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Large.pdf/ }));
    await screen.findByRole("heading", { name: "Large.pdf" });
    expect(screen.queryByRole("button", { name: "Open" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Unknown.png/ }));
    await screen.findByRole("heading", { name: "Unknown.png" });
    expect(screen.queryByRole("button", { name: "Open" })).toBeNull();
  });

  it("keeps one full-width list through 820 pixels", async () => {
    renderScreen();
    const list = await screen.findByTestId("raven-drive-list");
    expect(list.parentElement?.className).toContain("min-[821px]:w-");
    expect(list.parentElement?.className).not.toContain("md:w-");
  });

  it("uses the full width for phone details and returns with Back", async () => {
    mocks.isPhone = true;
    renderScreen();
    fireEvent.click(await screen.findByRole("button", { name: /Zed.html/ }));
    const back = await screen.findByRole("button", { name: "Back" });
    await waitFor(() => expect(document.activeElement).toBe(back));
    expect(screen.queryByTestId("raven-drive-list")).toBeNull();
    fireEvent.click(back);
    expect(screen.getByTestId("raven-drive-list")).not.toBeNull();
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole("button", { name: /Zed.html/ }),
      ),
    );
  });

  it("supports arrows, Enter, F2 and Delete outside text inputs", async () => {
    renderScreen();
    const list = await screen.findByTestId("raven-drive-list");
    await screen.findByText("Alpha");
    fireEvent.keyDown(list, { key: "Enter" });
    fireEvent.keyDown(list, { key: "F2" });
    fireEvent.keyDown(list, { key: "Delete" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(mocks.remove).not.toHaveBeenCalled();
    fireEvent.keyDown(list, { key: "ArrowDown" });
    fireEvent.keyDown(list, { key: "ArrowDown" });
    fireEvent.keyDown(list, { key: "ArrowDown" });
    fireEvent.keyDown(list, { key: "Enter" });
    await waitFor(() =>
      expect(mocks.fetch).toHaveBeenCalledWith(
        expect.stringContaining("/files?"),
        expect.anything(),
      ),
    );
    fireEvent.keyDown(list, { key: "F2" });
    expect(await screen.findByDisplayValue("Zed.html")).not.toBeNull();
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    fireEvent.keyDown(list, { key: "Delete" });
    await waitFor(() =>
      expect(mocks.remove).toHaveBeenCalledWith(
        "mailbox-one",
        expect.objectContaining({ itemIds: ["z-file"] }),
      ),
    );
  });

  it("leaves file shortcuts alone on row controls", async () => {
    renderScreen();
    await screen.findByText("Alpha");
    const star = screen.getAllByRole("button", { name: "Add star" })[0];
    fireEvent.keyDown(star, { key: "Delete" });
    fireEvent.keyDown(star, { key: "F2" });
    expect(mocks.remove).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("keeps deleting rows visible and preserves another row's pending state", async () => {
    let finishFirst!: (value: { data: unknown }) => void;
    let finishSecond!: (value: { data: unknown }) => void;
    mocks.remove
      .mockImplementationOnce(
        () => new Promise((resolve) => (finishFirst = resolve)),
      )
      .mockImplementationOnce(
        () => new Promise((resolve) => (finishSecond = resolve)),
      );
    renderScreen();
    fireEvent.keyDown(await screen.findByTestId("raven-drive-list"), {
      key: "ArrowDown",
    });
    fireEvent.keyDown(screen.getByTestId("raven-drive-list"), {
      key: "Delete",
    });
    expect(await screen.findByText("Moving...")).not.toBeNull();
    expect(screen.getByText("Alpha")).not.toBeNull();
    fireEvent.keyDown(screen.getByTestId("raven-drive-list"), {
      key: "ArrowDown",
    });
    fireEvent.keyDown(screen.getByTestId("raven-drive-list"), {
      key: "Delete",
    });
    await waitFor(() => expect(mocks.remove).toHaveBeenCalledTimes(2));
    finishFirst({ data: { completed: true, item: { id: "folder-a" } } });
    await waitFor(() => expect(screen.queryByText("Alpha")).toBeNull());
    expect(screen.getByText("Beta")).not.toBeNull();
    expect(screen.getByText("Moving...")).not.toBeNull();
    finishSecond({
      data: { completed: false, item: { id: "folder-b" }, note: "Not deleted" },
    });
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalled());
    expect(screen.getByText("Beta")).not.toBeNull();
    expect(screen.queryByText("Moving...")).toBeNull();
  });

  it("polls only pending rows with the same task before reporting Done", async () => {
    mocks.remove
      .mockResolvedValueOnce({
        data: {
          results: [
            {
              completed: false,
              item: { id: "z-file", taskId: "task-one" },
            },
            { completed: true, item: { id: "folder-a" } },
          ],
        },
      })
      .mockResolvedValueOnce({
        data: {
          results: [
            { completed: true, item: { id: "z-file", taskId: "task-one" } },
          ],
        },
      });
    renderScreen();
    fireEvent.click(
      await screen.findByRole("checkbox", { name: "Select Zed.html" }),
    );
    fireEvent.click(screen.getByRole("checkbox", { name: "Select Alpha" }));
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    await waitFor(
      () => {
        expect(mocks.remove).toHaveBeenCalledTimes(2);
        expect(mocks.remove).toHaveBeenLastCalledWith("mailbox-one", {
          itemIds: ["z-file"],
          taskIds: { "z-file": "task-one" },
          spaceId: undefined,
        });
        expect(mocks.toastSuccess).toHaveBeenCalled();
      },
      { timeout: 2500 },
    );
  });

  it("polls a pending move with the same task", async () => {
    mocks.move
      .mockResolvedValueOnce({
        data: {
          results: [
            {
              completed: false,
              item: { id: "z-file", taskId: "move-one", moved: false },
            },
          ],
        },
      })
      .mockResolvedValueOnce({
        data: {
          results: [
            {
              completed: true,
              item: { id: "z-file", taskId: "move-one", moved: true },
            },
          ],
        },
      });
    renderScreen();
    fireEvent.click(
      await screen.findByRole("checkbox", { name: "Select Zed.html" }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Move" }));
    const moveDialog = await screen.findByRole("dialog");
    fireEvent.click(
      within(moveDialog).getByRole("button", { name: "Move here" }),
    );
    await waitFor(
      () => {
        expect(mocks.move).toHaveBeenCalledTimes(2);
        expect(mocks.move).toHaveBeenLastCalledWith(
          "mailbox-one",
          expect.objectContaining({
            itemIds: ["z-file"],
            taskIds: { "z-file": "move-one" },
          }),
        );
      },
      { timeout: 2500 },
    );
  });

  it("moves through named folders, loads every page, and blocks descendants", async () => {
    mocks.fetch.mockImplementation(async (url: string) => {
      if (url.includes("/spaces")) return Response.json(spaces);
      if (url.includes("folderId=folder-b"))
        return Response.json({
          ...files,
          folderId: "folder-b",
          path: [{ id: "folder-b", name: "Beta" }],
          items: [],
        });
      if (url.includes("marker=page-2"))
        return Response.json({
          ...files,
          items: [{ id: "folder-c", name: "Gamma", kind: "folder" }],
          nextMarker: null,
        });
      return Response.json({ ...files, nextMarker: "page-2" });
    });
    renderScreen();
    fireEvent.click(
      await screen.findByRole("checkbox", { name: "Select Alpha" }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Move" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).queryByDisplayValue("root")).toBeNull();
    expect(
      within(dialog).getByRole("button", { name: "Alpha" }),
    ).toHaveProperty("disabled", true);
    fireEvent.click(
      await within(dialog).findByRole("button", { name: "Show more" }),
    );
    expect(await within(dialog).findByText("Gamma")).not.toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "Beta" }));
    expect(
      await within(dialog).findByRole("button", { name: "My Raven Drive" }),
    ).not.toBeNull();
    expect(within(dialog).getByRole("button", { name: "Beta" })).not.toBeNull();
    expect(
      within(dialog).getByRole("button", { name: "New folder" }),
    ).not.toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "Move here" }));
    await waitFor(() =>
      expect(mocks.move).toHaveBeenCalledWith(
        "mailbox-one",
        expect.objectContaining({ toFolderId: "folder-b" }),
      ),
    );
  });

  it("loads more in the current folder while another folder's page is slow", async () => {
    let finishRootPage!: (response: Response) => void;
    mocks.fetch.mockImplementation(async (url: string) => {
      if (url.includes("/spaces")) return Response.json(spaces);
      if (url.includes("marker=root-page"))
        return new Promise<Response>((resolve) => {
          finishRootPage = resolve;
        });
      if (url.includes("folderId=folder-b"))
        return Response.json({
          ...files,
          folderId: "folder-b",
          path: [{ id: "folder-b", name: "Beta" }],
          items: url.includes("marker=b-page")
            ? [{ id: "folder-c", name: "Gamma", kind: "folder" }]
            : [],
          nextMarker: url.includes("marker=b-page") ? null : "b-page",
        });
      return Response.json({ ...files, nextMarker: "root-page" });
    });
    renderScreen();
    fireEvent.click(
      await screen.findByRole("checkbox", { name: "Select Zed.html" }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Move" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(
      await within(dialog).findByRole("button", { name: "Show more" }),
    );
    fireEvent.click(within(dialog).getByRole("button", { name: "Beta" }));
    fireEvent.click(
      await within(dialog).findByRole("button", { name: "Show more" }),
    );
    expect(await within(dialog).findByText("Gamma")).not.toBeNull();
    finishRootPage(Response.json({ ...files, items: [], nextMarker: null }));
  });

  it("loads another page with a keyboard-accessible button", async () => {
    mocks.fetch.mockImplementation(async (url: string) => {
      if (url.includes("/spaces")) return Response.json(spaces);
      if (url.includes("marker=page-2"))
        return Response.json({
          ...files,
          items: [{ id: "file-a", name: "Aardvark.pdf", kind: "file" }],
          nextMarker: null,
        });
      return Response.json({ ...files, nextMarker: "page-2" });
    });
    renderScreen();
    fireEvent.focus(await screen.findByRole("button", { name: /Zed.html/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Show more" }));
    expect(await screen.findByText("Aardvark.pdf")).not.toBeNull();
    expect(screen.getByText("Alpha")).not.toBeNull();
    expect(screen.queryByRole("button", { name: "Show more" })).toBeNull();
    fireEvent.keyDown(screen.getByTestId("raven-drive-list"), { key: "F2" });
    expect(await screen.findByDisplayValue("Zed.html")).not.toBeNull();
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });

    mocks.remove.mockResolvedValueOnce({
      data: {
        results: [
          { completed: false, item: { id: "file-a" }, note: "Not deleted" },
        ],
      },
    });
    fireEvent.click(
      screen.getByRole("checkbox", { name: "Select Aardvark.pdf" }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith({
        description: "Not deleted",
      }),
    );
    expect(screen.getByText("Aardvark.pdf")).not.toBeNull();
    expect(screen.queryByRole("button", { name: "Show more" })).toBeNull();
  });

  it("shows recycle-bin deletion dates and loads another bin page", async () => {
    const trashedAt = "2025-03-04T12:00:00Z";
    mocks.fetch.mockImplementation(async (url: string) => {
      if (url.includes("/spaces")) return Response.json(spaces);
      if (url.includes("/recycle-bin")) {
        return Response.json({
          items: url.includes("marker=page-2")
            ? [{ id: "old-two", name: "Second.txt", kind: "file" }]
            : [
                {
                  id: "old-one",
                  name: "First.txt",
                  kind: "file",
                  trashedAt,
                },
              ],
          nextMarker: url.includes("marker=page-2") ? null : "page-2",
        });
      }
      return Response.json(files);
    });
    renderScreen("space=space-one");
    await screen.findByText("Alpha");
    const trigger = (
      await screen.findAllByRole("button", {
        name: "My Raven Drive",
      })
    )[0];
    fireEvent.pointerDown(trigger);
    fireEvent.click(trigger);
    fireEvent.click(await screen.findByText("Recycle bin"));
    expect(await screen.findByText(formatWhen(trashedAt))).not.toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Show more" }));
    await waitFor(() =>
      expect(mocks.fetch).toHaveBeenCalledWith(
        expect.stringContaining("marker=page-2"),
        expect.anything(),
      ),
    );
    expect(await screen.findByText("Second.txt")).not.toBeNull();
    expect(screen.getByText("First.txt")).not.toBeNull();
  });

  it("does not report Done when a single-item restore fails", async () => {
    mocks.restore.mockResolvedValueOnce({
      data: { completed: false, item: { id: "old-one" }, note: "Not restored" },
    });
    mocks.fetch.mockImplementation(async (url: string) => {
      if (url.includes("/spaces")) return Response.json(spaces);
      if (url.includes("/recycle-bin"))
        return Response.json({
          items: [{ id: "old-one", name: "First.txt", kind: "file" }],
          nextMarker: null,
        });
      return Response.json(files);
    });
    renderScreen("space=space-one");
    await screen.findByText("Alpha");
    const trigger = (
      await screen.findAllByRole("button", {
        name: "My Raven Drive",
      })
    )[0];
    fireEvent.pointerDown(trigger);
    fireEvent.click(trigger);
    fireEvent.click(await screen.findByText("Recycle bin"));
    fireEvent.click(await screen.findByRole("button", { name: "Restore" }));
    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith({
        description: "Not restored",
      }),
    );
    expect(mocks.toastSuccess).not.toHaveBeenCalled();
  });

  it("shows setup state without creating a drive", async () => {
    mocks.fetch.mockImplementation(
      async () =>
        new Response(
          JSON.stringify({ ...spaces, spaces: [], availability: "setting_up" }),
          { status: 200 },
        ),
    );
    renderScreen();
    expect(await screen.findByText(/being set up/)).not.toBeNull();
    expect(mocks.fetch).toHaveBeenCalledWith("/api/user/raven-drive/spaces");
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["setting_up", /being set up/, true],
    ["not_linked", /No Raven Drive is linked yet/, false],
  ] as const)("shows the %s text and polls only while setting up", async (availability, text, polls) => {
    const timeout = vi.spyOn(globalThis, "setTimeout");
    mocks.fetch.mockImplementation(
      async () =>
        new Response(JSON.stringify({ ...spaces, spaces: [], availability }), {
          status: 200,
        }),
    );
    renderScreen();
    expect(await screen.findByText(text)).not.toBeNull();
    const scheduled = timeout.mock.calls.some(([, delay]) => delay === 5000);
    timeout.mockRestore();
    expect(scheduled).toBe(polls);
  });

  describe("document editor", () => {
    const withDoc = (editor: boolean) =>
      mocks.fetch.mockImplementation(async (url: string) => {
        const doc = { id: "doc-1", name: "Plan.docx", kind: "file", size: 20 };
        const value = url.includes("/spaces")
          ? { ...spaces, ...(editor ? { editor: true } : {}) }
          : url.includes("/recycle-bin")
            ? { items: [] }
            : { ...files, items: [doc] };
        return new Response(JSON.stringify(value), { status: 200 });
      });

    it("shows Edit and New for Word files when the editor is set up", async () => {
      withDoc(true);
      renderScreen();
      fireEvent.click(await screen.findByRole("button", { name: /Plan.docx/ }));
      const edit = await screen.findByRole("link", { name: "Edit" });
      expect(edit.getAttribute("href")).toBe(
        "/mailbox-one/storage/raven-drive/edit/doc-1",
      );
      expect(screen.getByRole("button", { name: "New" })).not.toBeNull();
    });

    it("shows no Edit and no New without the editor", async () => {
      withDoc(false);
      renderScreen();
      fireEvent.click(await screen.findByRole("button", { name: /Plan.docx/ }));
      await screen.findByRole("link", { name: /Download/ });
      expect(screen.queryByRole("link", { name: "Edit" })).toBeNull();
      expect(screen.queryByRole("button", { name: "New" })).toBeNull();
    });
  });
});
