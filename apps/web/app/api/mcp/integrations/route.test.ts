import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";

const settings = vi.hoisted(() => ({ configured: true }));

vi.mock("server-only", () => ({}));
vi.mock("@/utils/prisma");
vi.mock("@/utils/middleware", () => ({
  withEmailAccount: (_name: string, handler: unknown) => handler,
}));
vi.mock("@/utils/crm/salesforce/api", () => ({
  isSalesforceConfigured: () => settings.configured,
}));

vi.mock("@/utils/mcp/providers/registry", () => ({
  getIntegrationProvider: () => ({ isConfigured: () => true }),
}));

import { GET } from "@/app/api/mcp/integrations/route";

const call = () =>
  (GET as unknown as (request: unknown) => Promise<Response>)({
    auth: { emailAccountId: "acc_1", userId: "user_1" },
  }).then((r) => r.json());

describe("integrations list", () => {
  beforeEach(() => {
    settings.configured = true;
    prisma.mcpConnection.findMany.mockResolvedValue([]);
    prisma.mcpIntegration.findMany.mockResolvedValue([]);
    prisma.salesforceConnection.findUnique.mockResolvedValue(null);
  });

  it("shows one Salesforce row that signs in directly", async () => {
    const { integrations } = await call();
    const rows = integrations.filter((row: { displayName: string }) =>
      row.displayName.startsWith("Salesforce"),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].direct).toEqual({
      app: "salesforce",
      state: "not_linked",
      isSandbox: false,
    });
  });

  it("says Not set up yet without the app settings", async () => {
    settings.configured = false;
    const { integrations } = await call();
    expect(integrations[0].direct.state).toBe("not_set_up");
  });

  it("shows Reconnect state for a lost link", async () => {
    prisma.salesforceConnection.findUnique.mockResolvedValue({
      needsReconnect: true,
    } as never);
    const { integrations } = await call();
    expect(integrations[0].direct.state).toBe("reconnect");
  });

  it("keeps an existing link through the go-between working and visible", async () => {
    prisma.mcpConnection.findMany.mockResolvedValue([
      {
        id: "c1",
        name: "salesforce",
        isActive: true,
        integration: { id: "i1", name: "salesforce" },
        tools: [],
      },
    ] as never);
    const { integrations } = await call();
    const legacy = integrations.find(
      (row: { name: string }) => row.name === "salesforce",
    );
    expect(legacy?.connection?.id).toBe("c1");
    expect(legacy?.displayName).toContain("earlier link");
  });

  it("does not offer the go-between entry to someone without that link", async () => {
    const { integrations } = await call();
    expect(
      integrations.some((row: { name: string }) => row.name === "salesforce"),
    ).toBe(false);
  });
});
