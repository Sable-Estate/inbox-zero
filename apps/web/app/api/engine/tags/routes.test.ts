import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { EngineHttpError } from "@/utils/engine/client";

const mocks = vi.hoisted(() => ({
  readPlaceTags: vi.fn(),
  taggedEmailIds: vi.fn(),
  getTagMenu: vi.fn(),
}));

vi.mock("@/utils/middleware", async () => {
  const { createWithAuthTestMiddleware } = await vi.importActual<
    typeof import("@/__tests__/helpers")
  >("@/__tests__/helpers");
  return createWithAuthTestMiddleware();
});
vi.mock("@/utils/engine/tags/read", () => ({
  readPlaceTags: mocks.readPlaceTags,
}));
vi.mock("@/utils/engine/tags/tagged-emails", () => ({
  taggedEmailIds: mocks.taggedEmailIds,
}));
vi.mock("@/utils/engine/tags/list", () => ({ getTagMenu: mocks.getTagMenu }));

import { GET as getMenu } from "./route";
import { GET as getRead } from "./read/route";
import { GET as getEmails } from "./emails/route";

const ctx = {} as never;
const url = (path: string, params: Record<string, string> = {}) =>
  new NextRequest(
    `http://localhost/api/engine/tags${path}?${new URLSearchParams(params)}`,
  );
const places = (n: number) =>
  JSON.stringify(
    Array.from({ length: n }, (_, i) => ({
      kind: "email",
      emailAccountId: "a",
      threadId: `t${i}`,
    })),
  );

describe("engine tag routes", () => {
  beforeEach(() => vi.clearAllMocks());

  it("reads for the signed-in person only", async () => {
    mocks.readPlaceTags.mockResolvedValue({
      enabled: true,
      tags: {},
      unavailable: [],
    });
    const response = await getRead(url("/read", { places: places(20) }), ctx);
    expect(response.status).toBe(200);
    expect(mocks.readPlaceTags.mock.calls[0][0]).toBe("user-1");
    expect(mocks.readPlaceTags.mock.calls[0][1]).toHaveLength(20);
  });

  it("refuses a malformed or oversized place list", async () => {
    await expect(
      getRead(url("/read", { places: "not json" }), ctx),
    ).rejects.toThrow();
    await expect(
      getRead(url("/read", { places: places(101) }), ctx),
    ).rejects.toThrow();
    expect(mocks.readPlaceTags).not.toHaveBeenCalled();
  });

  it("an engine that does not answer is a 502 with a code, nothing else", async () => {
    mocks.readPlaceTags.mockRejectedValue(new EngineHttpError(0, "timeout"));
    const response = await getRead(url("/read", { places: places(1) }), ctx);
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ error: "engine_unavailable" });
  });

  it("filter by a tag that is gone answers 404 so the filter can be cleared; a failure never answers ids", async () => {
    mocks.taggedEmailIds.mockRejectedValueOnce(
      new EngineHttpError(404, "not_found"),
    );
    const gone = await getEmails(url("/emails", { tagId: "x" }), ctx);
    expect(gone.status).toBe(404);
    mocks.taggedEmailIds.mockRejectedValueOnce(
      new EngineHttpError(503, "storage_unavailable"),
    );
    const failed = await getEmails(url("/emails", { tagId: "x" }), ctx);
    expect(failed.status).toBe(502);
    expect(await failed.json()).toEqual({ error: "engine_unavailable" });
  });

  it("the menu says disabled when the engine is off", async () => {
    mocks.getTagMenu.mockResolvedValue({
      enabled: false,
      tags: [],
      mailAfter: {},
    });
    const response = await getMenu(url(""), ctx);
    expect(await response.json()).toMatchObject({ enabled: false });
  });
});
