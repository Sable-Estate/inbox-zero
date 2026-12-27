import { beforeEach, describe, expect, it, vi } from "vitest";

const search = vi.hoisted(() => vi.fn());

vi.mock("server-only", () => ({}));
vi.mock("@/utils/middleware", () => ({
  withAuth: (_name: string, handler: unknown) => handler,
}));
vi.mock("@/utils/crm/search", () => ({ searchSalesforce: search }));

import { GET } from "@/app/api/search/salesforce/route";

const call = (text: string) =>
  (GET as unknown as (request: unknown) => Promise<Response>)({
    url: `https://app.example/api/search/salesforce?text=${encodeURIComponent(text)}`,
    auth: { userId: "user_1" },
  });

describe("Salesforce search route", () => {
  beforeEach(() => {
    search.mockReset();
    search.mockResolvedValue({ status: "none" });
  });

  it("searches as the signed-in person", async () => {
    await call("northwind");
    expect(search).toHaveBeenCalledWith("user_1", "northwind");
  });

  it("takes the same 200 characters the AI tools take, and no more", async () => {
    expect((await call("a".repeat(200))).status).toBe(200);
    const refused = await call("a".repeat(201));
    expect(refused.status).toBe(400);
    expect(search).toHaveBeenCalledTimes(1);
  });

  it("answers none for empty text", async () => {
    const response = await call("   ");
    expect(await response.json()).toEqual({ status: "none" });
    expect(search).not.toHaveBeenCalled();
  });
});
