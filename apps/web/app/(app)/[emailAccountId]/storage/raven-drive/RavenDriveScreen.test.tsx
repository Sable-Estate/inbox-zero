// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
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
}));
vi.mock("@/providers/EmailAccountProvider", () => ({
  useAccount: () => ({ emailAccountId: "mailbox-one" }),
}));
vi.mock("./use-is-phone", () => ({ useIsPhone: () => mocks.isPhone }));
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
    expect(
      screen.queryByRole("button", { name: "Open" }),
    ).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Zed.html/ }));
    expect(
      await screen.findByRole("link", { name: /Download/ }),
    ).toHaveAttribute("download", "Zed.html");
    expect(
      screen.queryByRole("button", { name: "Open" }),
    ).not.toBeInTheDocument();
  });

  it("uses the full width for phone details and returns with Back", async () => {
    mocks.isPhone = true;
    renderScreen();
    fireEvent.click(await screen.findByRole("button", { name: /Zed.html/ }));
    expect(
      await screen.findByRole("button", { name: "Back" }),
    ).toBeInTheDocument();
    expect(screen.queryByTestId("raven-drive-list")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(screen.getByTestId("raven-drive-list")).toBeInTheDocument();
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
    expect(await screen.findByDisplayValue("Zed.html")).toBeInTheDocument();
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    fireEvent.keyDown(list, { key: "Delete" });
    await waitFor(() => expect(mocks.remove).toHaveBeenCalled());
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
    expect(await screen.findByText(/being set up/)).toBeInTheDocument();
    expect(mocks.fetch).toHaveBeenCalledWith("/api/user/raven-drive/spaces");
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
  });
});
