import { beforeEach, describe, expect, it, vi } from "vitest";
import { env } from "@/env";
import prisma from "@/utils/__mocks__/prisma";
import { createScopedLogger } from "@/utils/logger";
import { saveOutputFromMcp } from "./save-output-from-mcp";

vi.mock("@/utils/prisma");

const { listMcpEmailAccounts } = vi.hoisted(() => ({
  listMcpEmailAccounts: vi.fn(),
}));
vi.mock("@/utils/mcp/account-selection", () => ({ listMcpEmailAccounts }));

describe("saveOutputFromMcp", () => {
  beforeEach(() => {
    listMcpEmailAccounts.mockResolvedValue([{ id: "ea_1" }, { id: "ea_2" }]);
    prisma.oauthClient.findUnique.mockResolvedValue(null);
    prisma.savedOutput.upsert.mockResolvedValue({ id: "out_1" } as never);
  });

  it("answers with a full web address in the person's first mailbox", async () => {
    expect(await save([])).toEqual({
      outputId: "out_1",
      href: `${env.NEXT_PUBLIC_BASE_URL}/ea_1/outputs/out_1`,
    });
    expect(env.NEXT_PUBLIC_BASE_URL).toMatch(/^https?:\/\//);
  });

  it("opens in the mailbox that the first source names", async () => {
    prisma.storageFile.findFirst.mockResolvedValue({
      id: "file_1",
      name: "Contract.pdf",
      webUrl: null,
      emailAccountId: "ea_2",
    } as never);

    const { href } = await save([{ kind: "file", fileId: "file_1" }]);

    expect(href).toBe(`${env.NEXT_PUBLIC_BASE_URL}/ea_2/outputs/out_1`);
  });

  it("answers without an address when the person has no mailbox", async () => {
    listMcpEmailAccounts.mockResolvedValue([]);

    expect(await save([])).toEqual({ outputId: "out_1" });
  });
});

function save(sources: Parameters<typeof saveOutputFromMcp>[0]["sources"]) {
  return saveOutputFromMcp({
    userId: "user_1",
    clientId: "client_1",
    title: "Weekly summary",
    text: "Here is the summary.",
    sources,
    logger: createScopedLogger("test"),
  });
}
