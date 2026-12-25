// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ComposeAttachmentList } from "./ComposeAttachmentList";

afterEach(() => {
  cleanup();
});

describe("ComposeAttachmentList", () => {
  it("shows name, size, and uploading progress while a Raven Drive file is downloading", () => {
    render(
      <ComposeAttachmentList
        attachments={[
          {
            id: "att-1",
            filename: "Plan.pdf",
            mimeType: "application/octet-stream",
            size: 2 * 1024 * 1024,
            disposition: "attachment",
            ravenDriveFileId: "drive-1",
            status: "uploading",
            progress: 40,
          },
        ]}
        forwardedAttachments={[]}
        isComposeWindow={false}
        onRemove={vi.fn()}
      />,
    );

    const item = screen.getByRole("listitem");
    expect(item.getAttribute("aria-busy")).toBe("true");
    expect(item.textContent).toContain("Plan.pdf");
    expect(item.textContent).toContain("2.0 MB");
    expect(item.textContent).toContain("Uploading…");
    expect(item.textContent).toContain("40%");
  });
});
