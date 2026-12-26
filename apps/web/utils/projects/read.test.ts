import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  listSubjects: vi.fn(),
  getSubject: vi.fn(),
}));
vi.mock("@/utils/prisma", () => ({
  default: {
    projectHidden: { findMany: async () => [] },
    projectItem: { findMany: async () => [] },
    projectCopy: { findMany: async () => [] },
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

import { listProjectsFor } from "@/utils/projects/read";

beforeEach(() => {
  vi.clearAllMocks();
  mocks.listSubjects.mockResolvedValue({
    subjects: [{ id: "pr1", name: "Harbor", type: "project", archived: false }],
  });
  mocks.getSubject.mockResolvedValue({ copies: [] });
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
