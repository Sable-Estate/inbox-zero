import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { App } from "../src/app";
import { webAddress } from "../src/links";
import { fakeHost, ok, permissions } from "./fake-host";

const entry = (
  link: string | null,
  editUrl: string | null,
  source = "linked",
) => ({
  id: "f1",
  name: "Menu.txt",
  kind: "file",
  source,
  sourceLabel: "Linked drive",
  size: 12,
  updatedAt: null,
  mimeType: "text/plain",
  emailAccountId: "acct-1",
  spaceId: null,
  link,
  editUrl,
  canShare: false,
});
const page = (
  link: string | null,
  editUrl: string | null,
  source = "linked",
) => ({
  permissions,
  appUrl: "https://raven.test",
  entries: [entry(link, editUrl, source)],
  nextMarker: null,
  spaceId: null,
  folderId: null,
  message: null,
});

describe("links the viewer opens", () => {
  afterEach(cleanup);

  it("accepts http and https addresses only", () => {
    expect(webAddress("https://example.test/a")).toBe("https://example.test/a");
    expect(webAddress("http://example.test/")).toBe("http://example.test/");
    for (const bad of [
      "javascript:alert(1)",
      "data:text/html,x",
      "file:///etc/passwd",
      "intent://x#Intent;end",
      "//example.test",
      "",
      null,
    ])
      expect(webAddress(bad), String(bad)).toBeNull();
  });

  it("does not hand a host an address of another kind", async () => {
    const host = fakeHost(
      {
        viewer_files: () =>
          ok(page("javascript:alert(1)", "https://edit.example.test/f")),
      },
      { displayMode: "fullscreen" },
    );
    render(<App host={host} />);
    await act(async () => {
      host.emitResult(
        ok({
          place: "files",
          itemId: "f1",
          permissions,
          appUrl: "https://raven.test",
        }),
      );
    });
    fireEvent.click(
      await screen.findByRole("button", { name: "Open by link" }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    await act(async () => undefined);
    expect(host.links).toEqual(["https://edit.example.test/f"]);
  });

  it("takes permissions and its own address only from the first result", async () => {
    const host = fakeHost(
      { viewer_files: () => ok(page(null, null, "raven")) },
      { displayMode: "fullscreen" },
    );
    render(<App host={host} />);
    await act(async () => {
      host.emitResult(
        ok({
          place: "files",
          itemId: "f1",
          permissions: { ...permissions, write: false, send: false },
          appUrl: "https://raven.test",
        }),
      );
    });
    await screen.findByText("Menu.txt");
    // A later answer that claims more rights or another address changes neither.
    await act(async () => {
      host.emitResult(
        ok({
          place: "files",
          itemId: "f1",
          permissions,
          appUrl: "https://elsewhere.test",
        }),
      );
    });
    await screen.findByText("Menu.txt");
    expect(screen.queryByRole("button", { name: "Delete" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Rename" })).toBeNull();
  });
});
