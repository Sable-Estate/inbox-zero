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
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  fetch: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
  openPreview: vi.fn(),
}));
vi.mock("@/components/Toast", () => ({
  toastSuccess: mocks.toastSuccess,
  toastError: mocks.toastError,
}));
vi.mock("@/components/email-list/AttachmentPreview", () => ({
  useAttachmentPreview: () => mocks.openPreview,
}));

import { FileVersions } from "./FileVersions";

const THREE = [
  {
    id: "v3",
    size: 3000,
    createdAt: "2026-12-20T15:30:00Z",
    createdBy: "Sam Example",
    isLatest: true,
  },
  { id: "v2", size: 2000, createdAt: "2026-12-19T09:00:00Z", isLatest: false },
  { id: "v1", size: 1000, createdAt: "2026-12-18T09:00:00Z", isLatest: false },
];

function serve(versions: typeof THREE) {
  let current = versions;
  mocks.fetch.mockImplementation(async (url: string, init?: RequestInit) => {
    if (init?.method === "POST") {
      const id = url.split("/restore")[0].split("/").pop();
      const before = current[0];
      const picked = current.find((v) => v.id === id)!;
      current = [
        { ...picked, id: `new-${id}`, isLatest: true },
        ...current.map((v) => ({ ...v, isLatest: false })),
      ];
      return Response.json({
        restored: true,
        current: current[0],
        previous: before,
      });
    }
    return Response.json({ versions: current });
  });
}

function mount() {
  const onRestored = vi.fn();
  render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
      <FileVersions
        fileId="file-1"
        name="notes.txt"
        mimeType="text/plain"
        emailAccountId="mailbox-one"
        onRestored={onRestored}
      />
    </SWRConfig>,
  );
  return { onRestored };
}

describe("Earlier versions panel", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal("fetch", mocks.fetch);
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("lists versions with Current on the newest and actions on older ones", async () => {
    serve(THREE);
    mount();
    fireEvent.click(screen.getByRole("button", { name: "Earlier versions" }));
    const dialog = await screen.findByRole("dialog");
    const items = await within(dialog).findAllByRole("listitem");
    expect(items).toHaveLength(3);
    expect(within(items[0]).getByText("Current")).toBeTruthy();
    expect(within(items[0]).getByText("Sam Example")).toBeTruthy();
    expect(
      within(items[0]).queryByRole("button", { name: "Restore" }),
    ).toBeNull();
    for (const older of items.slice(1)) {
      expect(
        within(older).getByRole("button", { name: "Restore" }),
      ).toBeTruthy();
      expect(
        within(older)
          .getByRole("link", { name: "Download" })
          .getAttribute("href"),
      ).toContain("/files/file-1/versions/");
    }
    expect(within(items[1]).queryByText("Sam Example")).toBeNull();
  });

  it("shows only 'No earlier versions yet.' when there is one version", async () => {
    serve([THREE[0]]);
    mount();
    fireEvent.click(screen.getByRole("button", { name: "Earlier versions" }));
    expect(await screen.findByText("No earlier versions yet.")).toBeTruthy();
    expect(screen.queryAllByRole("listitem")).toHaveLength(0);
    expect(screen.queryByRole("button", { name: "Restore" })).toBeNull();
  });

  it("restores at once, once, and Undo restores the version that was current", async () => {
    serve(THREE);
    const { onRestored } = mount();
    fireEvent.click(screen.getByRole("button", { name: "Earlier versions" }));
    const dialog = await screen.findByRole("dialog");
    const restore = (
      await within(dialog).findAllByRole("button", { name: "Restore" })
    )[0];
    fireEvent.click(restore);
    fireEvent.click(restore);

    await waitFor(() => expect(mocks.toastSuccess).toHaveBeenCalled());
    const posts = () =>
      mocks.fetch.mock.calls.filter(([, init]) => init?.method === "POST");
    expect(posts()).toHaveLength(1);
    expect(posts()[0][0]).toContain("/versions/v2/restore");
    expect(onRestored).toHaveBeenCalled();
    const toast = mocks.toastSuccess.mock.calls[0][0];
    expect(toast.description).toBe("Restored");
    expect(toast.action.label).toBe("Undo");

    await toast.action.onClick();
    expect(posts()).toHaveLength(2);
    expect(posts()[1][0]).toContain("/versions/v3/restore");
  });

  it("says the version is already current when nothing was restored", async () => {
    mocks.fetch.mockImplementation(async (_url: string, init?: RequestInit) =>
      init?.method === "POST"
        ? Response.json({
            restored: false,
            current: THREE[1],
            previous: THREE[0],
          })
        : Response.json({ versions: THREE }),
    );
    mount();
    fireEvent.click(screen.getByRole("button", { name: "Earlier versions" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(
      (await within(dialog).findAllByRole("button", { name: "Restore" }))[0],
    );
    await waitFor(() => expect(mocks.toastSuccess).toHaveBeenCalled());
    const toast = mocks.toastSuccess.mock.calls[0][0];
    expect(toast.description).toBe("This version is already current.");
    expect(toast.action).toBeUndefined();
  });

  it("says the file changed when another version became current meanwhile", async () => {
    mocks.fetch.mockImplementation(async (_url: string, init?: RequestInit) =>
      init?.method === "POST"
        ? Response.json({
            restored: false,
            current: THREE[0],
            previous: THREE[0],
          })
        : Response.json({ versions: THREE }),
    );
    mount();
    fireEvent.click(screen.getByRole("button", { name: "Earlier versions" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(
      (await within(dialog).findAllByRole("button", { name: "Restore" }))[0],
    );
    await waitFor(() => expect(mocks.toastSuccess).toHaveBeenCalled());
    const toast = mocks.toastSuccess.mock.calls[0][0];
    expect(toast.description).toBe(
      "The file changed, so nothing was restored. Try again.",
    );
    expect(toast.action).toBeUndefined();
  });

  it("uses real buttons that take focus, and Escape closes the panel", async () => {
    serve(THREE);
    mount();
    const opener = screen.getByRole("button", { name: "Earlier versions" });
    opener.focus();
    expect(document.activeElement).toBe(opener);
    expect(opener.tagName).toBe("BUTTON");
    fireEvent.click(opener);
    const dialog = await screen.findByRole("dialog");
    const restore = (
      await within(dialog).findAllByRole("button", { name: "Restore" })
    )[0];
    expect(restore.tagName).toBe("BUTTON");
    restore.focus();
    expect(document.activeElement).toBe(restore);
    fireEvent.keyDown(dialog, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("keeps every action a full-size touch target at phone width", async () => {
    window.innerWidth = 375;
    serve(THREE);
    mount();
    const opener = screen.getByRole("button", { name: "Earlier versions" });
    expect(opener.className).toContain("min-h-[44px]");
    fireEvent.click(opener);
    const dialog = await screen.findByRole("dialog");
    expect(dialog.className).toContain("w-[calc(100vw-1.5rem)]");
    for (const button of await within(dialog).findAllByRole("button", {
      name: "Restore",
    }))
      expect(button.className).toContain("min-h-[44px]");
  });
});
