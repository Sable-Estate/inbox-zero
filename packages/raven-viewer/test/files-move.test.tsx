import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createUndo } from "../src/undo";
import { files } from "../src/views/files/view";
import { fakeHost, ok, permissions } from "./fake-host";
import { viewerWithNav } from "./viewer-context";

const entry = {
  id: "f1",
  name: "Menu.txt",
  kind: "file",
  source: "raven",
  sourceLabel: "Raven Drive",
  size: 12,
  updatedAt: null,
  mimeType: "text/plain",
  emailAccountId: "acct-1",
  spaceId: "space-1",
  link: null,
  editUrl: null,
  canShare: false,
};
const page = {
  permissions,
  appUrl: "https://raven.test",
  entries: [entry],
  nextMarker: null,
  spaceId: null,
  folderId: null,
  message: null,
};

function setup(tools: Parameters<typeof fakeHost>[0]) {
  const host = fakeHost({
    viewer_files: () => ok(page),
    viewer_file_read: () => new Error("no preview"),
    ...tools,
  });
  const undo = createUndo(60_000);
  const Wrapper = viewerWithNav(host, "files", { undo });
  const Full = files.Full;
  render(
    <Wrapper>
      <Full />
    </Wrapper>,
  );
  return { host, undo };
}

async function deleteMenu() {
  fireEvent.click(await screen.findByText("Menu.txt"));
  fireEvent.click(await screen.findByRole("button", { name: "Delete" }));
}

describe("deleting a file the drive moves slowly", () => {
  beforeEach(() => vi.useFakeTimers({ shouldAdvanceTime: true }));
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("shows Moving… and offers Undo only when the move is finished", async () => {
    const { host, undo } = setup({
      delete_drive_item: (args) =>
        args.taskId
          ? ok({ completed: true, item: { status: "in recycle bin" } })
          : ok({
              completed: false,
              item: { status: "still moving", taskId: "t1" },
            }),
    });
    await deleteMenu();
    await screen.findByText("Moving…");
    expect(undo.state()).toBeNull();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1600);
    });
    await waitFor(() => expect(screen.queryByText("Menu.txt")).toBeNull());
    expect(undo.state()?.label).toBe("Deleted");
    expect(
      host.calls.filter((c) => c.name === "delete_drive_item")[1].args.taskId,
    ).toBe("t1");
  });

  it("brings the row back with a plain line when the move fails", async () => {
    const { undo } = setup({
      delete_drive_item: () =>
        ok({ completed: false, item: { id: "f1", status: "unknown" } }),
    });
    await deleteMenu();
    await screen.findByText(/could not be moved/i);
    expect(screen.getByText("Menu.txt")).toBeTruthy();
    expect(screen.queryByText("Moving…")).toBeNull();
    expect(undo.state()).toBeNull();
  });

  it("keeps the row out and the restore going until a restore is finished", async () => {
    let restores = 0;
    const { undo } = setup({
      delete_drive_item: () =>
        ok({ completed: true, item: { status: "in recycle bin" } }),
      restore_drive_item: (args) => {
        restores += 1;
        return args.taskId
          ? ok({ completed: true, item: { status: "restored" } })
          : ok({
              completed: false,
              item: { status: "still moving", taskId: "r1" },
            });
      },
    });
    await deleteMenu();
    await waitFor(() => expect(undo.state()?.label).toBe("Deleted"));
    const undone = undo.undo();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1600);
    });
    expect(await undone).toBe(true);
    expect(restores).toBe(2);
    await screen.findByText("Menu.txt");
  });
});
