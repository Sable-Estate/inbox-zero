// @vitest-environment jsdom

import { cleanup, render, screen } from "@testing-library/react";
import { SWRConfig } from "swr";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/utils/email/inline-image-cache", () => ({
  getLoadedInlineImages: () => undefined,
  inlineImageCacheKey: () => "key",
  retainInlineImages: () => () => undefined,
  storeLoadedInlineImage: () => undefined,
  withLoadedInlineImages: (_key: string, html: string) => html,
}));

import { ItemReader } from "./ItemReader";

vi.stubGlobal(
  "ResizeObserver",
  class {
    observe() {}
    unobserve() {}
    disconnect() {}
  },
);

afterEach(cleanup);

describe("an item of a project", () => {
  it("never runs a script or a javascript: link of an email", async () => {
    const html =
      '<p>Hello</p><script>window.__ran = true</script><a href="javascript:window.__ran=true">click</a><img src="x" onerror="window.__ran=true">';
    const { container } = render(
      <SWRConfig
        value={{
          fetcher: async () => ({
            status: "ok",
            data: {
              kind: "email",
              title: "Made-up subject",
              sentAt: null,
              sharedBy: "Ana",
              from: [{ address: "a@example.invalid", name: null }],
              to: [],
              cc: [],
              html,
              text: null,
              attachments: [],
            },
          }),
        }}
      >
        <ItemReader projectId="p1" shareId="s1" onOpenItem={() => undefined} />
      </SWRConfig>,
    );
    expect(await screen.findByText("Made-up subject")).toBeDefined();
    await new Promise((resolve) => setTimeout(resolve, 50));
    const frames = [...container.querySelectorAll("iframe")];
    const documents = frames.map((frame) => frame.getAttribute("srcdoc") ?? "");
    expect(frames.length).toBeGreaterThan(0);
    for (const doc of documents) {
      expect(doc).not.toMatch(/<script[^>]*>[^<]*__ran/i);
      expect(doc).not.toMatch(/javascript:/i);
      expect(doc).not.toMatch(/onerror/i);
    }
    expect((window as { __ran?: boolean }).__ran).toBeUndefined();
  });

  it("offers a file only as a download", async () => {
    render(
      <SWRConfig
        value={{
          fetcher: async () => ({
            status: "ok",
            data: {
              kind: "file",
              title: "plan.pdf",
              sentAt: null,
              sharedBy: "Ana",
              mime: "application/pdf",
              size: 10,
            },
          }),
        }}
      >
        <ItemReader projectId="p1" shareId="s2" onOpenItem={() => undefined} />
      </SWRConfig>,
    );
    const link = await screen.findByRole("link", { name: /Download/ });
    expect(link.getAttribute("href")).toBe(
      "/api/user/projects/p1/items/s2/file",
    );
    expect(link.hasAttribute("download")).toBe(true);
  });

  it("names a sharer who is gone through the translations", async () => {
    render(
      <SWRConfig
        value={{
          fetcher: async () => ({
            status: "ok",
            data: {
              kind: "file",
              title: "plan.pdf",
              sentAt: null,
              sharedBy: null,
              mime: "application/pdf",
              size: 10,
            },
          }),
        }}
      >
        <ItemReader projectId="p1" shareId="s3" onOpenItem={() => undefined} />
      </SWRConfig>,
    );
    expect(await screen.findByText(/Former colleague/)).toBeDefined();
  });
});
