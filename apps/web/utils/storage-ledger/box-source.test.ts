import { describe, expect, it, vi } from "vitest";
import { runBoxSource } from "@/utils/storage-ledger/box-source";
import type { PassPage } from "@/utils/storage-ledger/types";

function router(routes: Record<string, () => Response>) {
  const calls: string[] = [];
  const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    calls.push(url);
    const key = Object.keys(routes).find((k) => url.includes(k));
    if (!key) throw new Error(`unrouted ${url}`);
    return routes[key]();
  }) as unknown as typeof fetch;
  return { calls, fetchFn };
}
const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status });
const noSleep = async () => undefined;

function collect() {
  const pages: PassPage[] = [];
  return {
    pages,
    onPage: async (p: PassPage) => {
      pages.push(p);
    },
  };
}

const boxFile = (id: string, extra = {}) => ({
  id,
  type: "file",
  name: `${id}.pdf`,
  size: 3,
  item_status: "active",
  owned_by: { login: "me@example.com" },
  path_collection: {
    entries: [
      { id: "0", name: "All Files" },
      { id: "5", name: "Taxes" },
    ],
  },
  ...extra,
});

describe("runBoxSource events", () => {
  it("a duplicated event_id produces one upsert", async () => {
    const { fetchFn, calls } = router({
      "/events": (() => {
        let n = 0;
        return () =>
          json(
            n++ === 0
              ? {
                  entries: [
                    {
                      event_id: "e1",
                      event_type: "ITEM_UPLOAD",
                      source: { id: "1", type: "file" },
                    },
                    {
                      event_id: "e1",
                      event_type: "ITEM_UPLOAD",
                      source: { id: "1", type: "file" },
                    },
                  ],
                  chunk_size: 2,
                  next_stream_position: "p2",
                }
              : { entries: [], chunk_size: 0, next_stream_position: "p3" },
          );
      })(),
      "/files/1": () => json(boxFile("1")),
    });
    const { pages, onPage } = collect();
    const result = await runBoxSource({
      token: "t",
      cursor: "p1",
      fetchFn,
      sleep: noSleep,
      onPage,
    });
    expect(result).toEqual({ cursor: "p3", full: false });
    expect(pages.flatMap((p) => p.upserts)).toHaveLength(1);
    expect(calls.filter((u) => u.includes("/files/1"))).toHaveLength(1);
  });

  it("an out-of-order event does not resurrect a trashed file", async () => {
    const { fetchFn } = router({
      "/events": (() => {
        let n = 0;
        return () =>
          json(
            n++ === 0
              ? {
                  entries: [
                    {
                      event_id: "e2",
                      event_type: "ITEM_TRASH",
                      source: { id: "1", type: "file" },
                    },
                    {
                      event_id: "e1",
                      event_type: "ITEM_UPDATE",
                      source: { id: "1", type: "file" },
                    },
                  ],
                  chunk_size: 2,
                  next_stream_position: "p2",
                }
              : { entries: [], chunk_size: 0, next_stream_position: "p2" },
          );
      })(),
      "/files/1": () => json(boxFile("1", { item_status: "trashed" })),
    });
    const { pages, onPage } = collect();
    await runBoxSource({
      token: "t",
      cursor: "p1",
      fetchFn,
      sleep: noSleep,
      onPage,
    });
    expect(pages[0].upserts).toEqual([]);
    expect(pages[0].deletedIds).toEqual(["1"]);
  });

  it("ignores preview and download events", async () => {
    const { fetchFn, calls } = router({
      "/events": () =>
        json({
          entries: [
            {
              event_id: "e1",
              event_type: "PREVIEW",
              source: { id: "1", type: "file" },
            },
            {
              event_id: "e2",
              event_type: "DOWNLOAD",
              source: { id: "2", type: "file" },
            },
          ],
          chunk_size: 0,
          next_stream_position: "p2",
        }),
    });
    const { pages, onPage } = collect();
    await runBoxSource({
      token: "t",
      cursor: "p1",
      fetchFn,
      sleep: noSleep,
      onPage,
    });
    expect(pages[0]).toEqual({ upserts: [], deletedIds: [] });
    expect(calls.some((u) => u.includes("/files/"))).toBe(false);
  });

  it("an expired stream_position triggers a full resync", async () => {
    const { fetchFn } = router({
      "stream_position=old": () => json({}, 400),
      "stream_position=now": () =>
        json({ entries: [], chunk_size: 0, next_stream_position: "fresh" }),
      "/folders/0/items": () => json({ entries: [boxFile("1")] }),
    });
    const { pages, onPage } = collect();
    const result = await runBoxSource({
      token: "t",
      cursor: "old",
      fetchFn,
      sleep: noSleep,
      onPage,
    });
    expect(result).toEqual({ cursor: "fresh", full: true });
    expect(pages[0].upserts[0]).toMatchObject({
      fileId: "1",
      folderPath: "/Taxes",
      mimeType: "application/pdf",
      ownerEmail: "me@example.com",
    });
  });

  it("a deleted file (404) is marked deleted", async () => {
    const { fetchFn } = router({
      "/events": (() => {
        let n = 0;
        return () =>
          json(
            n++ === 0
              ? {
                  entries: [
                    {
                      event_id: "e1",
                      event_type: "DELETE",
                      source: { id: "1", type: "file" },
                    },
                  ],
                  chunk_size: 1,
                  next_stream_position: "p2",
                }
              : { entries: [], chunk_size: 0, next_stream_position: "p2" },
          );
      })(),
      "/files/1": () => json({}, 404),
    });
    const { pages, onPage } = collect();
    await runBoxSource({
      token: "t",
      cursor: "p1",
      fetchFn,
      sleep: noSleep,
      onPage,
    });
    expect(pages[0].deletedIds).toEqual(["1"]);
  });
});

describe("runBoxSource full pass", () => {
  it("walks subfolders and ends when a folder returns 403", async () => {
    const { fetchFn, calls } = router({
      "stream_position=now": () =>
        json({ entries: [], chunk_size: 0, next_stream_position: "s0" }),
      "/folders/0/items": () =>
        json({
          entries: [
            { id: "10", type: "folder", name: "A", item_status: "active" },
            { id: "11", type: "folder", name: "B", item_status: "active" },
            boxFile("1"),
          ],
        }),
      "/folders/10/items": () => json({}, 403),
      "/folders/11/items": () => json({ entries: [boxFile("2")] }),
    });
    const { pages, onPage } = collect();
    const result = await runBoxSource({
      token: "t",
      cursor: null,
      fetchFn,
      sleep: noSleep,
      onPage,
    });
    expect(result).toEqual({ cursor: "s0", full: true });
    expect(pages.flatMap((p) => p.upserts).map((e) => e.fileId)).toEqual([
      "1",
      "2",
    ]);
    expect(calls.some((u) => u.includes("/folders/11/items"))).toBe(true);
  });

  it("follows the marker to the last page", async () => {
    let n = 0;
    const { fetchFn } = router({
      "stream_position=now": () =>
        json({ entries: [], chunk_size: 0, next_stream_position: "s0" }),
      "/folders/0/items": () =>
        json(
          n++ === 0
            ? { entries: [boxFile("1")], next_marker: "M" }
            : { entries: [boxFile("2")] },
        ),
    });
    const { pages, onPage } = collect();
    await runBoxSource({
      token: "t",
      cursor: null,
      fetchFn,
      sleep: noSleep,
      onPage,
    });
    expect(pages.flatMap((p) => p.upserts)).toHaveLength(2);
  });

  it("never calls a content or download endpoint", async () => {
    const { fetchFn, calls } = router({
      "stream_position=now": () =>
        json({ entries: [], chunk_size: 0, next_stream_position: "s0" }),
      "/folders/0/items": () => json({ entries: [boxFile("1")] }),
    });
    await runBoxSource({
      token: "t",
      cursor: null,
      fetchFn,
      sleep: noSleep,
      onPage: async () => undefined,
    });
    for (const url of calls) expect(url).not.toMatch(/\/content|download/);
  });
});
