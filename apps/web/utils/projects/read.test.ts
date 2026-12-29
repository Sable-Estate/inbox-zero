import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  listSubjects: vi.fn(),
  getSubject: vi.fn(),
  items: [] as Record<string, unknown>[],
  copies: [] as Record<string, unknown>[],
}));
vi.mock("@/utils/prisma", () => ({
  default: {
    projectHidden: { findMany: async () => [], findUnique: async () => null },
    projectItem: {
      findMany: async (args: { where: { personId?: string } }) =>
        args.where.personId ? [] : mocks.items,
    },
    projectCopy: { findMany: async () => mocks.copies },
    enginePerson: { findMany: async () => [] },
    engineConnection: { findMany: async () => [] },
    user: { findMany: async () => [] },
  },
}));
vi.mock("@/utils/engine/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/utils/engine/client")>()),
  listSubjects: (...args: unknown[]) => mocks.listSubjects(...args),
  getSubject: (...args: unknown[]) => mocks.getSubject(...args),
}));
vi.mock("@/utils/projects/access", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/utils/projects/access")>()),
  requireProjectPerson: async () => ({
    personId: "p1",
    claim: { personId: "p1", orgId: "o1" },
  }),
}));

import { listProjectsFor, readProject } from "@/utils/projects/read";

beforeEach(() => {
  vi.clearAllMocks();
  mocks.listSubjects.mockResolvedValue({
    subjects: [{ id: "pr1", name: "Harbor", type: "project", archived: false }],
  });
  mocks.getSubject.mockResolvedValue({ copies: [] });
  mocks.items = [];
  mocks.copies = [];
});

describe("listProjectsFor", () => {
  it("hands a given signal to the listing and to every project read", async () => {
    const signal = AbortSignal.timeout(1000);
    await listProjectsFor("u1", signal);
    expect(mocks.listSubjects.mock.calls[0][1]).toEqual({ signal });
    expect(mocks.getSubject.mock.calls[0][2]).toEqual({ signal });
  });

  it("gives them no signal when none is given", async () => {
    await listProjectsFor("u1");
    expect(mocks.listSubjects.mock.calls[0][1]).toEqual({ signal: undefined });
    expect(mocks.getSubject.mock.calls[0][2]).toEqual({ signal: undefined });
  });
});

describe("readProject correspondents", () => {
  beforeEach(() => {
    mocks.getSubject.mockResolvedValue({
      id: "pr1",
      name: "Harbor",
      type: "project",
      archived: false,
      owner_id: "p1",
      needs_owner: false,
      members: [],
      copies: [{ id: "old" }, { id: "new" }],
    });
    const row = (shareId: string, sentAt: string) => ({
      shareId,
      state: "ready",
      personId: "p1",
      sentAt: new Date(sentAt),
      itemId: shareId,
      source: "gmail",
    });
    mocks.items = [
      row("old", "2026-01-01T00:00:00Z"),
      row("new", "2026-06-01T00:00:00Z"),
    ];
    mocks.copies = ["old", "new"].map((shareId) => ({
      shareId,
      kind: "email",
      meta: { people: [{ address: `${shareId}@made-up.example` }] },
    }));
  });

  it("keeps the order other pages see unless newest first is asked for", async () => {
    const plain = await readProject("u1", "pr1");
    expect(plain.correspondents.map((c) => c.address)).toEqual([
      "old@made-up.example",
      "new@made-up.example",
    ]);
    const recent = await readProject("u1", "pr1", {
      correspondentsNewestFirst: true,
    });
    expect(recent.correspondents.map((c) => c.address)).toEqual([
      "new@made-up.example",
      "old@made-up.example",
    ]);
  });
});
