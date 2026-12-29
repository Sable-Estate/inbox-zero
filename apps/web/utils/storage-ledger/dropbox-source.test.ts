import { describe, expect, it, vi } from "vitest";
import { runDropboxSource } from "@/utils/storage-ledger/dropbox-source";
import type { PassPage } from "@/utils/storage-ledger/types";

type Reply = { status?: number; body: unknown };

function dropbox(replies: Record<string, Reply[]>) {
  const calls: { url: string; body: unknown }[] = [];
  const fetchFn = vi.fn(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({
        url,
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
      });
      const queue =
        replies[url.replace("https://api.dropboxapi.com/2/files/", "")];
      const reply = queue?.shift();
      if (!reply) throw new Error(`unrouted ${url}`);
      return new Response(JSON.stringify(reply.body), {
        status: reply.status ?? 200,
      });
    },
  ) as unknown as typeof fetch;
  return { calls, fetchFn };
}

const file = (id: string, name: string, extra = {}) => ({
  ".tag": "file",
  id,
  name,
  path_display: `/Taxes/${name}`,
  server_modified: "2026-12-01T00:00:00Z",
  size: 5,
  content_hash: "h",
  ...extra,
});

function collect() {
  const pages: PassPage[] = [];
  return {
    pages,
    onPage: async (p: PassPage) => {
      pages.push(p);
    },
  };
}

describe("runDropboxSource", () => {
  it("an invalid cursor triggers a full resync, never an empty page", async () => {
    const { fetchFn, calls } = dropbox({
      "list_folder/continue": [
        {
          status: 409,
          body: { error_summary: "reset/..", error: { ".tag": "reset" } },
        },
      ],
      list_folder: [
        {
          body: {
            entries: [file("id:1", "a.pdf")],
            cursor: "C2",
            has_more: false,
          },
        },
      ],
    });
    const { pages, onPage } = collect();
    const result = await runDropboxSource({
      token: "t",
      cursor: "STALE",
      fetchFn,
      onPage,
    });
    expect(result).toEqual({ cursor: "C2", full: true });
    expect(pages.flatMap((p) => p.upserts).map((e) => e.fileId)).toEqual([
      "id:1",
    ]);
    expect(calls.map((c) => c.url.split("/files/")[1])).toEqual([
      "list_folder/continue",
      "list_folder",
    ]);
  });

  it("follows has_more to the end of a full pass", async () => {
    const { fetchFn } = dropbox({
      list_folder: [
        {
          body: {
            entries: [file("id:1", "a.pdf")],
            cursor: "C1",
            has_more: true,
          },
        },
      ],
      "list_folder/continue": [
        {
          body: {
            entries: [file("id:2", "b.xlsx")],
            cursor: "C2",
            has_more: true,
          },
        },
        {
          body: {
            entries: [
              file("id:3", "c.png"),
              { ".tag": "folder", id: "id:f", name: "x" },
            ],
            cursor: "C3",
            has_more: false,
          },
        },
      ],
    });
    const { pages, onPage } = collect();
    const result = await runDropboxSource({
      token: "t",
      cursor: null,
      fetchFn,
      onPage,
    });
    expect(result).toEqual({ cursor: "C3", full: true });
    expect(pages.flatMap((p) => p.upserts).map((e) => e.fileId)).toEqual([
      "id:1",
      "id:2",
      "id:3",
    ]);
  });

  it("maps metadata and sends the recursive metadata listing", async () => {
    const { fetchFn, calls } = dropbox({
      list_folder: [
        {
          body: {
            entries: [file("id:1", "a.pdf", { sharing_info: {} })],
            cursor: "C",
            has_more: false,
          },
        },
      ],
    });
    const { pages, onPage } = collect();
    await runDropboxSource({ token: "t", cursor: null, fetchFn, onPage });
    expect(calls[0].body).toMatchObject({
      path: "",
      recursive: true,
      include_deleted: false,
    });
    expect(pages[0].upserts[0]).toMatchObject({
      name: "a.pdf",
      folderPath: "/Taxes",
      mimeType: "application/pdf",
      shared: true,
      checksum: "h",
    });
  });

  it("applies changes from the saved cursor without a full pass", async () => {
    const { fetchFn, calls } = dropbox({
      "list_folder/continue": [
        {
          body: {
            entries: [file("id:9", "new.csv")],
            cursor: "C9",
            has_more: false,
          },
        },
      ],
    });
    const { pages, onPage } = collect();
    const result = await runDropboxSource({
      token: "t",
      cursor: "C8",
      fetchFn,
      onPage,
    });
    expect(result).toEqual({ cursor: "C9", full: false });
    expect(pages[0].upserts).toHaveLength(1);
    expect(calls).toHaveLength(1);
  });

  it("lists everything again when a file was removed, so the ledger can mark it deleted", async () => {
    const { fetchFn } = dropbox({
      "list_folder/continue": [
        {
          body: {
            entries: [{ ".tag": "deleted", name: "gone.pdf" }],
            cursor: "C9",
            has_more: false,
          },
        },
      ],
      list_folder: [
        {
          body: {
            entries: [file("id:1", "a.pdf")],
            cursor: "C10",
            has_more: false,
          },
        },
      ],
    });
    const { onPage } = collect();
    expect(
      await runDropboxSource({ token: "t", cursor: "C8", fetchFn, onPage }),
    ).toEqual({
      cursor: "C10",
      full: true,
    });
  });

  it("never calls a content or download endpoint", async () => {
    const { fetchFn, calls } = dropbox({
      list_folder: [
        {
          body: {
            entries: [file("id:1", "a.pdf")],
            cursor: "C",
            has_more: false,
          },
        },
      ],
    });
    await runDropboxSource({
      token: "t",
      cursor: null,
      fetchFn,
      onPage: async () => undefined,
    });
    for (const { url } of calls) {
      expect(url).toContain("api.dropboxapi.com/2/files/list_folder");
      expect(url).not.toMatch(
        /content\.dropboxapi|download|get_temporary_link/,
      );
    }
  });
});
