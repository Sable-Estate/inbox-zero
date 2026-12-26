// @vitest-environment jsdom

import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { SWRConfig } from "swr";
import { NuqsTestingAdapter } from "nuqs/adapters/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  isPhone: false,
  fetch: vi.fn(),
  remove: vi.fn(async () => ({ data: {} })),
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
  moveRavenDriveItemsAction: async () => ({ data: { results: [] } }),
  renameRavenDriveItemAction: async () => ({ data: {} }),
  restoreRavenDriveItemAction: async () => ({ data: {} }),
  shareRavenDriveItemAction: async () => ({ data: {} }),
  starRavenDriveItemAction: async () => ({ data: {} }),
  stopRavenDriveShareAction: async () => ({ data: {} }),
}));

import { RavenDriveScreen } from "./RavenDriveScreen";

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

function renderScreen() {
  return render(
    <SWRConfig value={{ dedupingInterval: 0, provider: () => new Map() }}>
      <NuqsTestingAdapter>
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

  it("uses the full width for phone details and returns with Back", async () => {
    mocks.isPhone = true;
    renderScreen();
    fireEvent.click(await screen.findByRole("button", { name: /Zed.html/ }));
    expect(await screen.findByRole("button", { name: "Back" })).not.toBeNull();
    expect(screen.queryByTestId("raven-drive-list")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(screen.getByTestId("raven-drive-list")).not.toBeNull();
  });

  it("supports arrows, Enter, F2 and Delete outside text inputs", async () => {
    renderScreen();
    const list = await screen.findByTestId("raven-drive-list");
    await screen.findByText("Alpha");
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
        expect.objectContaining({ itemIds: ["z-file"] }),
      ),
    );
  });

  it("polls a pending delete with the same task before reporting Done", async () => {
    mocks.remove
      .mockResolvedValueOnce({
        data: {
          results: [
            {
              completed: false,
              item: { id: "z-file", taskId: "task-one" },
            },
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
    fireEvent.click(await screen.findByRole("button", { name: /Zed.html/ }));
    fireEvent.click(screen.getByRole("button", { name: "More actions" }));
    fireEvent.click(await screen.findByText("Delete"));
    await waitFor(
      () => {
        expect(mocks.remove).toHaveBeenCalledTimes(2);
        expect(mocks.remove).toHaveBeenLastCalledWith(
          expect.objectContaining({ taskIds: { "z-file": "task-one" } }),
        );
        expect(mocks.toastSuccess).toHaveBeenCalled();
      },
      { timeout: 2500 },
    );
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
    fireEvent.click(await screen.findByRole("button", { name: "Show more" }));
    expect(await screen.findByText("Aardvark.pdf")).not.toBeNull();
    expect(screen.getByText("Alpha")).not.toBeNull();
  });

  it("shows setup state without creating a drive", async () => {
    mocks.fetch.mockImplementation(
      async () =>
        new Response(
          JSON.stringify({ ...spaces, spaces: [], availability: "not_linked" }),
          { status: 200 },
        ),
    );
    renderScreen();
    expect(await screen.findByText(/being set up/)).not.toBeNull();
    expect(mocks.fetch).toHaveBeenCalledWith("/api/user/raven-drive/spaces");
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
  });
});
