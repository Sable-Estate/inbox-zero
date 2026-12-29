// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  GetRavenDriveFilesResponse,
  RavenDriveFileItem,
} from "@/app/api/user/raven-drive/files/route";
import { RavenDrivePickerDialog } from "./RavenDrivePickerDialog";

const fetchMock = vi.fn();

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function jsonPage(page: GetRavenDriveFilesResponse) {
  return Response.json(page);
}

describe("RavenDrivePickerDialog", () => {
  it("shows loading state on slow answer, displays size and date, and handles empty folders", async () => {
    let resolvePage!: (response: Response) => void;
    fetchMock.mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          resolvePage = resolve;
        }),
    );

    render(
      <RavenDrivePickerDialog
        emailAccountId="acc-1"
        onAttach={vi.fn()}
        onOpenChange={vi.fn()}
        open
      />,
    );

    expect(screen.getByRole("status").textContent).toContain("Loading files");

    resolvePage(
      jsonPage({
        folderId: "root",
        items: [
          {
            id: "folder-empty",
            name: "Empty Folder",
            kind: "folder",
          },
          {
            id: "f-1",
            name: "Summary.pdf",
            kind: "file",
            size: 1536,
            updatedAt: "2026-12-10T12:00:00Z",
          },
        ],
        nextMarker: null,
      }),
    );

    const fileRow = await screen.findByRole("checkbox", {
      name: /Summary\.pdf/,
    });
    expect(fileRow.textContent).toContain("2 KB");
    expect(fileRow.textContent).toContain("2026");

    // Enter empty folder
    fetchMock.mockResolvedValueOnce(
      jsonPage({ folderId: "folder-empty", items: [], nextMarker: null }),
    );
    fireEvent.click(screen.getByRole("button", { name: /Empty Folder/ }));
    expect(await screen.findByText("This folder is empty.")).toBeTruthy();
  });

  it("shows an error with Try again and recovers when retried", async () => {
    fetchMock
      .mockResolvedValueOnce(
        Response.json({ error: "Upstream unavailable" }, { status: 502 }),
      )
      .mockResolvedValueOnce(
        jsonPage({
          folderId: "root",
          items: [
            {
              id: "f-1",
              name: "Recovered.pdf",
              kind: "file",
              size: 512,
              updatedAt: "2026-12-01T10:00:00Z",
            },
          ],
          nextMarker: null,
        }),
      );

    render(
      <RavenDrivePickerDialog
        emailAccountId="acc-1"
        onAttach={vi.fn()}
        onOpenChange={vi.fn()}
        open
      />,
    );

    expect(await screen.findByRole("alert")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));

    expect(
      await screen.findByRole("checkbox", { name: /Recovered\.pdf/ }),
    ).toBeTruthy();
  });

  it("supports paging with Load more and filtering the open folder", async () => {
    fetchMock
      .mockResolvedValueOnce(
        jsonPage({
          folderId: "root",
          items: [{ id: "f-1", name: "Alpha.pdf", kind: "file", size: 100 }],
          nextMarker: "marker-2",
        }),
      )
      .mockResolvedValueOnce(
        jsonPage({
          folderId: "root",
          items: [{ id: "f-2", name: "Beta.docx", kind: "file", size: 200 }],
          nextMarker: null,
        }),
      );

    render(
      <RavenDrivePickerDialog
        emailAccountId="acc-1"
        onAttach={vi.fn()}
        onOpenChange={vi.fn()}
        open
      />,
    );

    await screen.findByRole("checkbox", { name: /Alpha\.pdf/ });
    const loadMore = screen.getByRole("button", { name: "Load more" });
    loadMore.focus();
    fireEvent.click(loadMore);

    const betaRow = await screen.findByRole("checkbox", { name: /Beta\.docx/ });
    expect(document.activeElement).toBe(betaRow);
    expect(screen.queryByRole("button", { name: "Load more" })).toBeNull();
    expect(fetchMock).toHaveBeenLastCalledWith(
      "/api/user/raven-drive/files?marker=marker-2",
      expect.anything(),
    );

    const filterInput = screen.getByRole("searchbox", {
      name: "Filter this folder",
    });
    fireEvent.change(filterInput, { target: { value: "beta" } });
    expect(screen.queryByRole("checkbox", { name: /Alpha\.pdf/ })).toBeNull();
    expect(screen.getByRole("checkbox", { name: /Beta\.docx/ })).toBeTruthy();

    fireEvent.change(filterInput, { target: { value: "does-not-exist" } });
    expect(screen.getByRole("status").textContent).toContain(
      "No matching files in this folder.",
    );
  });

  it("lets a user pick three files across two folders, navigate back, and closes immediately on Attach 3 files", async () => {
    let resolveAttach!: () => void;
    const onAttach = vi.fn(
      (_files: RavenDriveFileItem[]) =>
        new Promise<void>((resolve) => {
          resolveAttach = resolve;
        }),
    );
    const onOpenChange = vi.fn();
    fetchMock.mockImplementation(async (url: string) => {
      if (url === "/api/user/raven-drive/files") {
        return jsonPage({
          folderId: "root",
          items: [
            { id: "dir-a", name: "Contracts", kind: "folder" },
            { id: "dir-b", name: "Receipts", kind: "folder" },
          ],
          nextMarker: null,
        });
      }
      if (url.includes("folderId=dir-a")) {
        return jsonPage({
          folderId: "dir-a",
          items: [
            { id: "f-a1", name: "NDA.pdf", kind: "file", size: 1024 },
            { id: "f-a2", name: "MSA.pdf", kind: "file", size: 2048 },
          ],
          nextMarker: null,
        });
      }
      if (url.includes("folderId=dir-b")) {
        return jsonPage({
          folderId: "dir-b",
          items: [{ id: "f-b1", name: "Hotel.pdf", kind: "file", size: 4096 }],
          nextMarker: null,
        });
      }
      return jsonPage({ folderId: "root", items: [], nextMarker: null });
    });

    render(
      <RavenDrivePickerDialog
        emailAccountId="acc-1"
        onAttach={onAttach}
        onOpenChange={onOpenChange}
        open
      />,
    );

    // Go into Contracts and pick 2 files
    fireEvent.click(await screen.findByRole("button", { name: /Contracts/ }));
    fireEvent.click(await screen.findByRole("checkbox", { name: /NDA\.pdf/ }));
    fireEvent.click(screen.getByRole("checkbox", { name: /MSA\.pdf/ }));
    expect(screen.getByRole("button", { name: "Attach 2 files" })).toBeTruthy();

    // Go back and into Receipts and pick 1 file
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    fireEvent.click(await screen.findByRole("button", { name: /Receipts/ }));
    fireEvent.click(
      await screen.findByRole("checkbox", { name: /Hotel\.pdf/ }),
    );

    const attachButton = screen.getByRole("button", {
      name: "Attach 3 files",
    });
    fireEvent.click(attachButton);

    // Picker closes immediately without waiting for onAttach downloads to finish.
    expect(onOpenChange).toHaveBeenCalledWith(false);
    await waitFor(() => expect(onAttach).toHaveBeenCalledTimes(1));
    expect(onAttach.mock.calls[0]?.[0].map((item) => item.id)).toEqual([
      "f-a1",
      "f-a2",
      "f-b1",
    ]);
    resolveAttach();
  });

  it("supports keyboard ArrowDown/ArrowUp focus navigation and marks already-attached files", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonPage({
        folderId: "root",
        items: [
          { id: "dir-1", name: "Docs", kind: "folder" },
          { id: "f-1", name: "Already.pdf", kind: "file", size: 100 },
          { id: "f-2", name: "Fresh.pdf", kind: "file", size: 200 },
        ],
        nextMarker: null,
      }),
    );

    render(
      <RavenDrivePickerDialog
        attachedDriveFileIds={new Set(["f-1"])}
        emailAccountId="acc-1"
        onAttach={vi.fn()}
        onOpenChange={vi.fn()}
        open
      />,
    );

    const folderBtn = await screen.findByRole("button", { name: /Docs/ });
    const alreadyRow = screen.getByRole("checkbox", { name: /Already\.pdf/ });
    const freshRow = screen.getByRole("checkbox", { name: /Fresh\.pdf/ });

    expect((alreadyRow as HTMLButtonElement).disabled).toBe(true);
    expect(alreadyRow.textContent).toContain("Attached");

    folderBtn.focus();
    fireEvent.keyDown(folderBtn, { key: "ArrowDown" });
    expect(document.activeElement).toBe(freshRow);
    fireEvent.keyDown(freshRow, { key: "ArrowUp" });
    expect(document.activeElement).toBe(folderBtn);
  });

  it("announces No matches in the files loaded so far with role=status and moves focus to the first new file after Load more", async () => {
    fetchMock
      .mockResolvedValueOnce(
        jsonPage({
          folderId: "root",
          items: [{ id: "f-1", name: "Alpha.pdf", kind: "file", size: 100 }],
          nextMarker: "marker-2",
        }),
      )
      .mockResolvedValueOnce(
        jsonPage({
          folderId: "root",
          items: [
            { id: "f-2", name: "Target.pdf", kind: "file", size: 200 },
            { id: "f-3", name: "Target-2.pdf", kind: "file", size: 300 },
          ],
          nextMarker: null,
        }),
      );

    render(
      <RavenDrivePickerDialog
        emailAccountId="acc-1"
        onAttach={vi.fn()}
        onOpenChange={vi.fn()}
        open
      />,
    );

    await screen.findByRole("checkbox", { name: /Alpha\.pdf/ });
    const filterInput = screen.getByRole("searchbox", {
      name: "Filter this folder",
    });
    fireEvent.change(filterInput, { target: { value: "target" } });

    expect(screen.getByRole("status").textContent).toContain(
      "No matches in the files loaded so far.",
    );
    expect(screen.queryByText("No matching files in this folder.")).toBeNull();

    const loadMoreButtons = screen.getAllByRole("button", {
      name: "Load more",
    });
    expect(loadMoreButtons).toHaveLength(1);
    loadMoreButtons[0]!.focus();
    fireEvent.click(loadMoreButtons[0]!);

    const firstNew = await screen.findByRole("checkbox", {
      name: /Target\.pdf/,
    });
    expect(document.activeElement).toBe(firstNew);
  });

  it("shows the reason with no Try again button and notifies parent when Raven Drive was switched off", async () => {
    const onDriveUnavailable = vi.fn();
    fetchMock.mockResolvedValueOnce(
      Response.json(
        { error: "Raven Drive can be added in settings." },
        { status: 403 },
      ),
    );

    render(
      <RavenDrivePickerDialog
        emailAccountId="acc-1"
        onAttach={vi.fn()}
        onDriveUnavailable={onDriveUnavailable}
        onOpenChange={vi.fn()}
        open
      />,
    );

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Raven Drive is turned off");
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(onDriveUnavailable).toHaveBeenCalledTimes(1);
  });

  it.each([
    [
      "No Raven Drive is linked yet. Turn Raven Drive off and on in Settings to set it up. If that doesn't help, ask your administrator.",
      "No Raven Drive is linked yet",
    ],
    [
      "Raven Drive is being set up. Try again in a minute.",
      "Raven Drive is being set up",
    ],
  ])("shows the text for the server message %#", async (message, shown) => {
    fetchMock.mockResolvedValueOnce(
      Response.json({ error: message }, { status: 503 }),
    );

    render(
      <RavenDrivePickerDialog
        emailAccountId="acc-1"
        onAttach={vi.fn()}
        onOpenChange={vi.fn()}
        open
      />,
    );

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain(shown);
    if (shown.includes("linked")) {
      expect(alert.textContent).not.toContain("being set up");
    }
  });

  it("marks files matched by isFileAttached as already attached for reopened drafts", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonPage({
        folderId: "root",
        items: [
          { id: "f-reopened", name: "Proposal.pdf", kind: "file", size: 4096 },
          { id: "f-new", name: "Other.pdf", kind: "file", size: 1024 },
        ],
        nextMarker: null,
      }),
    );

    render(
      <RavenDrivePickerDialog
        emailAccountId="acc-1"
        isFileAttached={(item) =>
          item.name === "Proposal.pdf" && item.size === 4096
        }
        onAttach={vi.fn()}
        onOpenChange={vi.fn()}
        open
      />,
    );

    const reopenedRow = await screen.findByRole("checkbox", {
      name: /Proposal\.pdf/,
    });
    expect((reopenedRow as HTMLButtonElement).disabled).toBe(true);
    expect(reopenedRow.textContent).toContain("Attached");

    const newRow = screen.getByRole("checkbox", { name: /Other\.pdf/ });
    expect((newRow as HTMLButtonElement).disabled).toBe(false);
  });
});
