import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getContact: vi.fn(),
  readTimeline: vi.fn(),
  listOpenItems: vi.fn(),
  search: vi.fn(),
  listProjectsFor: vi.fn(),
  listSubjects: vi.fn(),
  getSubject: vi.fn(),
  rows: vi.fn(),
  projectItems: vi.fn(),
  holdingWhere: vi.fn(),
}));
vi.mock("@/utils/prisma", () => ({
  default: {
    engineConnection: { findMany: async () => [] },
    projectHidden: { findMany: async () => [] },
    projectItem: {
      findMany: async (args: { where: { OR?: unknown } }) => {
        if (args.where.OR) mocks.holdingWhere(args.where);
        return args.where.OR ? mocks.projectItems() : [{ shareId: "s1" }];
      },
    },
  },
}));
vi.mock("@/utils/engine/contacts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/utils/engine/contacts")>()),
  engineSubjectOfUser: async () => ({ personId: "p1", orgId: "o1" }),
  ownAddressesOf: async () => new Set<string>(),
}));
vi.mock("@/utils/engine/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/utils/engine/client")>()),
  getContact: (...args: unknown[]) => mocks.getContact(...args),
  readTimeline: (...args: unknown[]) => mocks.readTimeline(...args),
  listOpenItems: (...args: unknown[]) => mocks.listOpenItems(...args),
  search: (...args: unknown[]) => mocks.search(...args),
  listSubjects: (...args: unknown[]) => mocks.listSubjects(...args),
  getSubject: (...args: unknown[]) => mocks.getSubject(...args),
}));
vi.mock("@/utils/engine/search", () => ({
  liveConnections: async () => [{ id: "conn" }],
  keepLiveItems: async (_u: string, _p: string, items: unknown[]) => ({
    keptItems: items,
  }),
}));
vi.mock("@/utils/projects/access", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/utils/projects/access")>()),
  getProjectPerson: async () => ({ claim: { personId: "p1", orgId: "o1" } }),
}));
vi.mock("@/utils/projects/read", () => ({
  listProjectsFor: (...args: unknown[]) => mocks.listProjectsFor(...args),
}));
vi.mock("@/utils/people/rows", () => ({
  activityRows: async (input: { items: unknown[] }) => ({
    rows: await mocks.rows(input),
    omitted: 0,
  }),
}));

import { emptyOwnShares, type OwnShares } from "@/utils/people/own-shares";
import { EngineHttpError } from "@/utils/engine/client";
import { readEmails, readEverything, readFiles } from "@/utils/people/activity";
import { readOpenItems } from "@/utils/people/open-items";
import { copyPlacesOf, projectsWithPerson } from "@/utils/people/projects";
import { ProjectsUnreachableError } from "@/utils/projects/access";

const subject = { personId: "p1", orgId: "o1" };
const KEYS = { standing: ["c|i"], originals: [] as string[] };
const contact = {
  id: "c1",
  me: false,
  addresses: ["ana@example.test"],
  handles: [],
};

// Answers when told, and runs out with the request's limit like the client.
function slow(signal: AbortSignal | undefined) {
  return new Promise<never>((_resolve, reject) => {
    signal?.addEventListener("abort", () =>
      reject(new EngineHttpError(0, "timeout")),
    );
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.projectItems.mockResolvedValue([]);
  mocks.getContact.mockResolvedValue(contact);
});

describe("one time limit for all engine calls of a request", () => {
  it("gives open items without titles when the limit is over", async () => {
    mocks.listOpenItems.mockResolvedValue({
      items: [1, 2, 3].map((n) => ({
        thread: `t${n}`,
        waiting_on: "me",
        item: { connection_id: "conn", item_id: `i${n}` },
        date: "2026-12-01T10:00:00Z",
        quiet: false,
      })),
    });
    mocks.search.mockImplementation((_s, _r, options) => slow(options?.signal));
    const views = await readOpenItems("u1", "c1", AbortSignal.timeout(100));
    expect(views.map((v) => [v.thread, v.title])).toEqual([
      ["t1", null],
      ["t2", null],
      ["t3", null],
    ]);
    // Every call of the request shares the one signal.
    const signals = mocks.search.mock.calls.map(([, , o]) => o?.signal);
    expect(new Set(signals).size).toBe(1);
  }, 3000);

  it("hands the request's limit to the project listing", async () => {
    mocks.listProjectsFor.mockResolvedValue([]);
    const signal = AbortSignal.timeout(1000);
    await projectsWithPerson("u1", subject, ["ana@example.test"], signal);
    expect(mocks.listProjectsFor).toHaveBeenCalledWith("u1", signal);
  });

  it("counts a project listing that is still running when the limit is over as not reachable", async () => {
    mocks.listProjectsFor.mockImplementation(
      (_u: string, signal?: AbortSignal) => slow(signal),
    );
    await expect(
      projectsWithPerson(
        "u1",
        subject,
        ["ana@example.test"],
        AbortSignal.timeout(100),
      ),
    ).rejects.toBeInstanceOf(ProjectsUnreachableError);
  }, 3000);

  it("gives the projects found so far, and says nothing is reachable only when nothing came", async () => {
    mocks.listProjectsFor.mockResolvedValue(
      ["a", "b", "c"].map((id) => ({ id, name: id, kind: "project" })),
    );
    const item = { connection_id: "x", item_id: "i" };
    mocks.search.mockImplementation((_s, request, options) =>
      request.filters.project === "a"
        ? Promise.resolve({ items: [item] })
        : slow(options?.signal),
    );
    const found = await projectsWithPerson(
      "u1",
      subject,
      ["ana@example.test"],
      AbortSignal.timeout(100),
    );
    expect(found.map((p) => p.id)).toEqual(["a"]);

    mocks.search.mockImplementation((_s, _r, options) => slow(options?.signal));
    await expect(
      projectsWithPerson(
        "u1",
        subject,
        ["ana@example.test"],
        AbortSignal.timeout(100),
      ),
    ).rejects.toBeInstanceOf(ProjectsUnreachableError);
  }, 3000);
});

describe("the Files tab", () => {
  const file = (id: string, role: string) => ({
    item_id: id,
    connection_id: "conn",
    people: [{ address: "ana@example.test", role }],
  });

  it("reads on until the page is full or the cursor ends, at most five pages", async () => {
    mocks.rows.mockImplementation(async ({ items }) =>
      items.map((i: { item_id: string }) => ({ key: i.item_id })),
    );
    mocks.search
      .mockResolvedValueOnce({ items: [file("x", "to")], next_cursor: "n1" })
      .mockResolvedValueOnce({ items: [file("y", "from")], next_cursor: null });
    const page = await readFiles("u1", "acc", "c1");
    expect(page.rows).toEqual([{ key: "y" }]);
    expect(page.nextCursor).toBeNull();
    expect(mocks.search).toHaveBeenCalledTimes(2);
    expect(mocks.search.mock.calls[1][1].cursor).toBe("n1");

    mocks.search.mockReset();
    mocks.search.mockImplementation(async () => ({
      items: [file("z", "to")],
      next_cursor: "more",
    }));
    const empty = await readFiles("u1", "acc", "c1");
    expect(empty.rows).toEqual([]);
    expect(empty.nextCursor).toBe("more");
    expect(mocks.search).toHaveBeenCalledTimes(5);
  });
});

describe("the activity reads share one limit", () => {
  const mail = (id: string) => ({ item_id: id, connection_id: "conn" });
  beforeEach(() => {
    mocks.rows.mockImplementation(async ({ items }) =>
      items.map((i: { item_id: string }) => ({ key: i.item_id })),
    );
  });

  it("gives the contact read and every search the same signal", async () => {
    mocks.search
      .mockResolvedValueOnce({ items: [], next_cursor: "n1" })
      .mockResolvedValueOnce({ items: [], next_cursor: null });
    await readEmails("u1", "acc", "c1");
    const signals = [
      mocks.getContact.mock.calls[0][2]?.signal,
      ...mocks.search.mock.calls.map(([, , o]) => o?.signal),
    ];
    expect(mocks.search).toHaveBeenCalledTimes(2);
    expect(signals.every((s) => s instanceof AbortSignal)).toBe(true);
    expect(new Set(signals).size).toBe(1);
  });

  it("gives the rows so far with the present cursor when the limit is over", async () => {
    mocks.search
      .mockResolvedValueOnce({ items: [mail("a")], next_cursor: "n1" })
      .mockImplementationOnce((_s, _r, options) => slow(options?.signal));
    const page = await readEmails(
      "u1",
      "acc",
      "c1",
      undefined,
      AbortSignal.timeout(100),
    );
    expect(page.rows).toEqual([{ key: "a" }]);
    expect(page.nextCursor).toBe("n1");
  }, 3000);

  it("says it can't be reached only when nothing came", async () => {
    mocks.search.mockImplementation((_s, _r, options) => slow(options?.signal));
    await expect(
      readEmails("u1", "acc", "c1", undefined, AbortSignal.timeout(100)),
    ).rejects.toBeInstanceOf(ProjectsUnreachableError);
  }, 3000);

  it("stops reading once the page is full", async () => {
    mocks.search.mockImplementation(async () => ({
      items: Array.from({ length: 50 }, (_, n) => mail(`m${n}`)),
      next_cursor: "more",
    }));
    const page = await readEmails("u1", "acc", "c1");
    expect(page.rows).toHaveLength(50);
    expect(page.nextCursor).toBe("more");
    expect(mocks.search).toHaveBeenCalledTimes(1);
  });

  it("starts with the cursor it is given", async () => {
    mocks.search.mockResolvedValue({ items: [], next_cursor: null });
    await readEmails("u1", "acc", "c1", "start");
    expect(mocks.search.mock.calls[0][1].cursor).toBe("start");
    mocks.readTimeline.mockResolvedValue({ items: [], next_cursor: null });
    await readEverything("u1", "acc", "c1", "tl");
    expect(mocks.readTimeline.mock.calls[0][1].cursor).toBe("tl");
    expect(mocks.readTimeline.mock.calls[0][2]?.signal).toBeInstanceOf(
      AbortSignal,
    );
  });
});

describe("what counts as an answer", () => {
  it("counts a project that says not found as an answer", async () => {
    mocks.listProjectsFor.mockResolvedValue(
      ["a", "b"].map((id) => ({ id, name: id, kind: "project" })),
    );
    mocks.search.mockImplementation((_s, request, options) =>
      request.filters.project === "a"
        ? Promise.reject(new EngineHttpError(404, "not_found"))
        : slow(options?.signal),
    );
    await expect(
      projectsWithPerson(
        "u1",
        subject,
        ["ana@example.test"],
        AbortSignal.timeout(100),
      ),
    ).resolves.toEqual([]);
  }, 3000);

  it("goes on with an error that is not a stopped call, even when the limit is over", async () => {
    mocks.listOpenItems.mockResolvedValue({
      items: [
        {
          thread: "t1",
          waiting_on: "me",
          item: { connection_id: "conn", item_id: "i1" },
          date: "2026-12-01T10:00:00Z",
          quiet: false,
        },
      ],
    });
    mocks.search.mockRejectedValue(new EngineHttpError(400, "bad_request"));
    await expect(
      readOpenItems("u1", "c1", AbortSignal.abort()),
    ).rejects.toBeInstanceOf(ProjectsUnreachableError);
  });
});

describe("colleagues' rows after the page's time is over", () => {
  it("keeps the colleague's row when the timeline used up the page's time", async () => {
    mocks.readTimeline.mockResolvedValue({
      items: [{ item_id: "i1", connection_id: "other" }],
      next_cursor: null,
    });
    mocks.listSubjects.mockImplementation(async (_c, options) => {
      if (options?.signal?.aborted) throw new EngineHttpError(0, "timeout");
      return { subjects: [{ id: "pr1", name: "Harbor" }] };
    });
    mocks.getSubject.mockResolvedValue({
      copies: [{ id: "s1", connection_id: "other", item_id: "i1" }],
    });
    mocks.rows.mockImplementation(
      async ({
        copyPlaces,
      }: {
        copyPlaces: (
          keys: unknown,
        ) => Promise<{ places: Map<string, unknown> }>;
      }) => [
        {
          places: (await copyPlaces({ standing: ["other|i1"], originals: [] }))
            .places.size,
        },
      ],
    );
    const page = AbortSignal.timeout(1);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(page.aborted).toBe(true);
    const result = await readEverything("u1", "acc", "c1", undefined, page);
    expect(result.rows).toEqual([{ places: 1 }]);
  });
});

describe("where colleagues' copies stand", () => {
  it("gives what it has when the limit is over", async () => {
    mocks.listSubjects.mockImplementation((_c, options) =>
      slow(options?.signal),
    );
    const { places, complete } = await copyPlacesOf(
      "u1",
      KEYS,
      AbortSignal.timeout(100),
    );
    expect(places.size).toBe(0);
    expect(complete).toBe(false);
    expect(mocks.listSubjects.mock.calls[0][1]?.signal).toBeInstanceOf(
      AbortSignal,
    );
  }, 3000);

  it("says it is incomplete when the limit ended with part of the projects", async () => {
    const page = AbortSignal.timeout(100);
    mocks.listSubjects.mockResolvedValue({
      subjects: Array.from({ length: 8 }, (_, n) => ({
        id: `pr${n}`,
        name: `Project ${n}`,
      })),
    });
    mocks.getSubject.mockImplementation(async (_c, id, options) => {
      if (id !== "pr0") return slow(options?.signal);
      return { copies: [{ id: "s1", connection_id: "c", item_id: "i" }] };
    });
    const { places, complete } = await copyPlacesOf("u1", KEYS, page);
    expect(complete).toBe(false);
    expect(places.size).toBe(1);
  }, 3000);

  it("is complete when every project answered", async () => {
    mocks.listSubjects.mockResolvedValue({
      subjects: [{ id: "pr1", name: "Harbor" }],
    });
    mocks.getSubject.mockResolvedValue({
      copies: [{ id: "s1", connection_id: "c", item_id: "i" }],
    });
    const { complete } = await copyPlacesOf(
      "u1",
      KEYS,
      AbortSignal.timeout(1000),
    );
    expect(complete).toBe(true);
  });

  it("names the same project every time for a mail in two projects: by name, then id", async () => {
    const copies = [{ id: "s1", connection_id: "c", item_id: "i" }];
    mocks.getSubject.mockResolvedValue({ copies });
    for (const order of [
      [
        { id: "b", name: "Harbor" },
        { id: "a", name: "Harbor" },
        { id: "z", name: "Anchor" },
      ],
      [
        { id: "z", name: "Anchor" },
        { id: "a", name: "Harbor" },
        { id: "b", name: "Harbor" },
      ],
    ]) {
      mocks.listSubjects.mockResolvedValue({ subjects: order });
      const { places } = await copyPlacesOf(
        "u1",
        KEYS,
        AbortSignal.timeout(1000),
      );
      expect(places.get("c|i")?.projectId).toBe("z");
    }
    mocks.listSubjects.mockResolvedValue({
      subjects: [
        { id: "b", name: "Harbor" },
        { id: "a", name: "Harbor" },
      ],
    });
    const { places } = await copyPlacesOf(
      "u1",
      KEYS,
      AbortSignal.timeout(1000),
    );
    expect(places.get("c|i")?.projectId).toBe("a");
  });
});

describe("the scan for places of copies that stand alone", () => {
  const subjects = Array.from({ length: 12 }, (_, n) => ({
    id: `pr${String(n).padStart(2, "0")}`,
    name: `Project ${String(n).padStart(2, "0")}`,
  }));
  const copy = { id: "s1", connection_id: "c", item_id: "i" };

  it("stops reading projects as soon as every wanted key has its place", async () => {
    mocks.listSubjects.mockResolvedValue({ subjects });
    mocks.getSubject.mockResolvedValue({ copies: [copy] });
    const { places, complete } = await copyPlacesOf(
      "u1",
      KEYS,
      AbortSignal.timeout(1000),
    );
    expect(places.size).toBe(1);
    expect(complete).toBe(true);
    expect(mocks.getSubject).toHaveBeenCalledTimes(5);
  });

  it("is complete when the keys were found, though later projects were never read", async () => {
    mocks.listSubjects.mockResolvedValue({ subjects });
    mocks.getSubject.mockImplementation(async (_c, id) =>
      id === "pr00" ? { copies: [copy] } : { copies: [] },
    );
    const { complete } = await copyPlacesOf(
      "u1",
      KEYS,
      AbortSignal.timeout(1000),
    );
    expect(complete).toBe(true);
  });

  it("is incomplete when a wanted key was not found and projects were left unread", async () => {
    const page = AbortSignal.timeout(100);
    mocks.listSubjects.mockResolvedValue({ subjects });
    mocks.getSubject.mockImplementation((_c, _id, options) =>
      slow(options?.signal),
    );
    const { complete } = await copyPlacesOf("u1", KEYS, page);
    expect(complete).toBe(false);
  }, 3000);

  it("asks our own records only among the projects the reader can see", async () => {
    mocks.listSubjects.mockResolvedValue({ subjects });
    mocks.projectItems.mockResolvedValue([]);
    mocks.getSubject.mockResolvedValue({ copies: [copy] });
    await copyPlacesOf("u1", KEYS, AbortSignal.timeout(1000));
    expect(mocks.holdingWhere.mock.calls[0][0].projectId).toEqual({
      in: subjects.map((s) => s.id),
    });
  });

  it("when no copy needs a place, reads the priority projects and stops, complete", async () => {
    mocks.listSubjects.mockResolvedValue({ subjects });
    mocks.projectItems.mockResolvedValueOnce([{ projectId: "pr03" }]);
    mocks.getSubject.mockResolvedValue({ copies: [] });
    const { complete } = await copyPlacesOf(
      "u1",
      { standing: [], originals: ["mine|m1"] },
      AbortSignal.timeout(1000),
    );
    expect(complete).toBe(true);
    // One batch of five, led by the priority project; the other seven are not read.
    expect(mocks.getSubject).toHaveBeenCalledTimes(5);
    expect(mocks.getSubject.mock.calls[0][1]).toBe("pr03");
  });

  it("reads first the projects that hold the wanted item by our own records", async () => {
    mocks.listSubjects.mockResolvedValue({ subjects });
    mocks.projectItems.mockResolvedValueOnce([{ projectId: "pr11" }]);
    mocks.getSubject.mockImplementation(async (_c, id) =>
      id === "pr11" ? { copies: [copy] } : { copies: [] },
    );
    const { places } = await copyPlacesOf(
      "u1",
      KEYS,
      AbortSignal.timeout(1000),
    );
    expect(places.get("c|i")?.projectId).toBe("pr11");
    expect(mocks.getSubject.mock.calls[0][1]).toBe("pr11");
    expect(mocks.getSubject.mock.calls.length).toBeLessThanOrEqual(5);
  });
});

describe("the scan for places: other cases", () => {
  const subjects = Array.from({ length: 12 }, (_, n) => ({
    id: `pr${String(n).padStart(2, "0")}`,
    name: `Project ${String(n).padStart(2, "0")}`,
  }));

  it("keeps the places the other projects gave when one project fails", async () => {
    mocks.listSubjects.mockResolvedValue({ subjects: subjects.slice(0, 3) });
    mocks.getSubject.mockImplementation(async (_c, id) => {
      if (id === "pr01") throw new EngineHttpError(500, "boom");
      return { copies: [{ id: "s1", connection_id: "c", item_id: "i" }] };
    });
    const { places, complete } = await copyPlacesOf(
      "u1",
      { standing: ["c|i"], originals: [] },
      AbortSignal.timeout(1000),
    );
    expect(places.get("c|i")?.projectId).toBe("pr00");
    expect(complete).toBe(false);
    const none = await copyPlacesOf(
      "u1",
      { standing: ["c|zzz"], originals: [] },
      AbortSignal.timeout(1000),
    );
    expect(none.complete).toBe(false);
  });

  it("names the person's own item in a project our records hold, before it stops", async () => {
    mocks.listSubjects.mockResolvedValue({ subjects });
    mocks.projectItems.mockResolvedValueOnce([{ projectId: "pr11" }]);
    mocks.getSubject.mockImplementation(async (_c, id) => ({
      copies:
        id === "pr11"
          ? [{ id: "s1", connection_id: "mine", item_id: "m1" }]
          : [{ id: "s1", connection_id: "c", item_id: "i" }],
    }));
    const { places } = await copyPlacesOf(
      "u1",
      { standing: ["c|i"], originals: ["mine|m1"] },
      AbortSignal.timeout(1000),
    );
    expect(places.get("mine|m1")?.projectId).toBe("pr11");
    expect(places.get("c|i")).toBeDefined();
  });
});

describe("the look-up for the originals of copies on a page", () => {
  const copy = (id: string, sentAt?: string) => ({
    item_id: id,
    connection_id: "conn",
    shared: true,
    ...(sentAt && { dates: { sent_at: sentAt } }),
  });

  async function lookUp(copies: unknown[]) {
    mocks.readTimeline.mockResolvedValue({ items: [], next_cursor: null });
    let originalsOf: (
      copies: unknown[],
      own: OwnShares,
    ) => Promise<Set<string>> = async () => new Set();
    mocks.rows.mockImplementation(async (input: { originalsOf: never }) => {
      originalsOf = input.originalsOf;
      return [];
    });
    await readEverything("u1", "acc", "c1");
    return originalsOf(copies, emptyOwnShares());
  }

  it("asks once for the person's items in the days the copies span, and keeps the originals that are there", async () => {
    mocks.search.mockResolvedValue({
      items: [
        { item_id: "m1", connection_id: "conn", op: "upsert" },
        { item_id: "m2", connection_id: "conn", op: "delete" },
        { item_id: "other", connection_id: "conn", op: "upsert" },
      ],
      next_cursor: null,
    });
    const found = await lookUp([
      copy("m1", "2026-12-10T10:00:00Z"),
      copy("m2", "2026-12-12T10:00:00Z"),
    ]);
    expect(mocks.search).toHaveBeenCalledTimes(1);
    expect(mocks.search.mock.calls[0][1].filters).toEqual({
      people: [["ana@example.test"]],
      dates: {
        from: "2026-12-09T10:00:00.000Z",
        to: "2026-12-13T10:00:00.000Z",
      },
    });
    expect([...found]).toEqual(["conn|m1"]);
  });

  it("leaves the dates open when one copy has no date or one that can't be read; its pages stay the bound", async () => {
    mocks.search.mockResolvedValue({ items: [], next_cursor: null });
    await lookUp([
      copy("m1", "2026-12-10T10:00:00Z"),
      copy("m2"),
      copy("m3", "not a date"),
    ]);
    expect(mocks.search.mock.calls[0][1].filters.dates).toBeUndefined();
  });

  it("leaves the dates open when no copy has a date that can be read", async () => {
    mocks.search.mockResolvedValue({ items: [], next_cursor: null });
    await lookUp([copy("m2"), copy("m3", "not a date")]);
    expect(mocks.search.mock.calls[0][1].filters.dates).toBeUndefined();
  });

  it("compares dates as times, not as text", async () => {
    mocks.search.mockResolvedValue({ items: [], next_cursor: null });
    await lookUp([
      copy("m1", "2026-12-10T12:00:00+05:00"),
      copy("m2", "2026-12-10T10:00:00Z"),
    ]);
    expect(mocks.search.mock.calls[0][1].filters.dates).toEqual({
      from: "2026-12-09T07:00:00.000Z",
      to: "2026-12-11T10:00:00.000Z",
    });
  });

  it("follows the cursor until every wanted original is found", async () => {
    mocks.search
      .mockResolvedValueOnce({
        items: [{ item_id: "m1", connection_id: "conn", op: "upsert" }],
        next_cursor: "c2",
      })
      .mockResolvedValueOnce({
        items: [{ item_id: "m2", connection_id: "conn", op: "upsert" }],
        next_cursor: "c3",
      });
    const found = await lookUp([copy("m1"), copy("m2")]);
    expect(mocks.search).toHaveBeenCalledTimes(2);
    expect(mocks.search.mock.calls[1][1].cursor).toBe("c2");
    expect([...found].sort()).toEqual(["conn|m1", "conn|m2"]);
  });

  it("keeps what the first pages found when a later page fails", async () => {
    mocks.search
      .mockResolvedValueOnce({
        items: [{ item_id: "m1", connection_id: "conn", op: "upsert" }],
        next_cursor: "c2",
      })
      .mockRejectedValueOnce(new EngineHttpError(500, "boom"));
    const found = await lookUp([copy("m1"), copy("m2")]);
    expect([...found]).toEqual(["conn|m1"]);
  });

  it("reads at most five pages and stops when the list ends", async () => {
    mocks.search.mockResolvedValue({ items: [], next_cursor: "more" });
    await lookUp([copy("m1")]);
    expect(mocks.search).toHaveBeenCalledTimes(5);
    mocks.search.mockReset();
    mocks.search
      .mockResolvedValueOnce({ items: [], next_cursor: "c2" })
      .mockResolvedValueOnce({ items: [], next_cursor: null });
    await lookUp([copy("m1")]);
    expect(mocks.search).toHaveBeenCalledTimes(2);
  });
});

describe("one limit for the timeline, the look-up and the places", () => {
  const readNothing = () =>
    mocks.rows.mockImplementation(
      async (input: {
        originalsOf: (c: unknown[], own: OwnShares) => Promise<unknown>;
        copyPlaces: (k: unknown) => Promise<unknown>;
      }) => {
        await input.originalsOf(
          [{ item_id: "m1", connection_id: "conn", shared: true }],
          emptyOwnShares(),
        );
        await input.copyPlaces(KEYS);
        return [];
      },
    );

  it("gives the look-up and the places what is left of the page's time, and at least 1.5 seconds when none is", async () => {
    readNothing();
    mocks.readTimeline.mockResolvedValue({ items: [], next_cursor: null });
    mocks.search.mockResolvedValue({ items: [], next_cursor: null });
    mocks.listSubjects.mockResolvedValue({ subjects: [] });
    const page = AbortSignal.timeout(30);
    await new Promise((resolve) => setTimeout(resolve, 60));
    await readEverything("u1", "acc", "c1", undefined, page);
    const lookup = mocks.search.mock.calls[0][2].signal as AbortSignal;
    const places = mocks.listSubjects.mock.calls[0][1].signal as AbortSignal;
    for (const given of [lookup, places]) {
      expect(given).not.toBe(page);
      expect(given.aborted).toBe(false);
    }
    await new Promise((resolve) => setTimeout(resolve, 1700));
    for (const given of [lookup, places]) expect(given.aborted).toBe(true);
  }, 6000);

  it("does not give a fresh 8 seconds to each step", async () => {
    readNothing();
    mocks.readTimeline.mockResolvedValue({ items: [], next_cursor: null });
    mocks.search.mockResolvedValue({ items: [], next_cursor: null });
    mocks.listSubjects.mockResolvedValue({ subjects: [] });
    const page = AbortSignal.timeout(100);
    await readEverything("u1", "acc", "c1", undefined, page);
    const lookup = mocks.search.mock.calls[0][2].signal as AbortSignal;
    await new Promise((resolve) => setTimeout(resolve, 1700));
    expect(lookup.aborted).toBe(true);
  }, 6000);
});
