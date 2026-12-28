import { beforeEach, describe, expect, it, vi } from "vitest";

const {
  handleRequest,
  mcpServerConstructor,
  registerTool,
  transportConstructor,
} = vi.hoisted(() => {
  const registerTool = vi.fn();
  const connect = vi.fn();
  const handleRequest = vi.fn();
  const mcpServerConstructor = vi.fn(
    class MockMcpServer {
      registerTool = registerTool;
      registerResource = vi.fn();
      connect = connect;
    },
  );
  const transportConstructor = vi.fn(
    class MockTransport {
      handleRequest = handleRequest;
    },
  );

  return {
    handleRequest,
    mcpServerConstructor,
    registerTool,
    transportConstructor,
  };
});

vi.mock("@modelcontextprotocol/sdk/server/mcp.js", () => ({
  McpServer: mcpServerConstructor,
}));
vi.mock(
  "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js",
  () => ({
    WebStandardStreamableHTTPServerTransport: transportConstructor,
  }),
);
vi.mock("@/app/api/user/stats/by-period/controller", () => ({
  getStatsByPeriod: vi.fn(),
}));
vi.mock("@/utils/stats/response-time/controller", () => ({
  getResponseTimeStats: vi.fn(),
}));
vi.mock("@/app/api/v1/rules/request", () => ({
  toRuleWriteInput: vi.fn(),
}));
vi.mock("@/app/api/v1/rules/serializers", () => ({
  apiRuleSelect: {},
  serializeRule: vi.fn(),
}));
vi.mock("@/app/api/v1/rules/validation", async (importActual) => {
  const actual =
    await importActual<typeof import("@/app/api/v1/rules/validation")>();
  return actual;
});
vi.mock("@/utils/email/provider", () => ({
  createEmailProvider: vi.fn(),
}));
vi.mock("@/utils/mcp/access", () => ({
  isMcpServerEnabledForUser: vi.fn(),
}));
vi.mock("@/utils/mcp/account-selection", () => ({
  listMcpEmailAccounts: vi.fn(),
  resolveMcpEmailAccount: vi.fn(),
}));
vi.mock("@/utils/mcp/mail-client-bundle", () => ({
  getMailClientResourceUri: vi.fn(),
  mailClientSupportsTwoCallSend: vi.fn(() => true),
  readMailClientHtml: vi.fn(),
}));
vi.mock("@/utils/mcp/drive-read", async (importActual) => ({
  ...(await importActual<typeof import("@/utils/mcp/drive-read")>()),
  readDriveFileForMcp: vi.fn(async () => ({ readable: true })),
}));
vi.mock("@/utils/mcp/pds-versions", async (importActual) => ({
  ...(await importActual<typeof import("@/utils/mcp/pds-versions")>()),
  readDriveFileVersionForMcp: vi.fn(async () => ({ readable: true })),
  listFileVersions: vi.fn(async () => ({ versions: [] })),
  restoreFileVersion: vi.fn(async () => ({ restored: true })),
}));
vi.mock("@/utils/prisma");
vi.mock("@/utils/outputs/save-output-from-mcp", () => ({
  saveOutputFromMcp: vi.fn(),
}));
vi.mock("@/utils/refs/store", () => ({
  askRefForThing: vi.fn(),
  getStoredRef: vi.fn(),
  getStoredRefs: vi.fn(),
}));
vi.mock("@/utils/refs/open", () => ({
  openByRef: vi.fn(),
}));
vi.mock("@/utils/redis", async () => {
  const { createMemoryRedis } = await import("@/utils/__mocks__/memory-redis");
  return { redis: createMemoryRedis() };
});
vi.mock("@/env", async (importActual) => {
  const actual = await importActual<typeof import("@/env")>();
  return { env: { ...actual.env } };
});
vi.mock("@/utils/premium/server", () => ({
  assertCanUseDigestsIfNeeded: vi.fn(),
}));
vi.mock("@/utils/rule/rule", () => ({
  createRule: vi.fn(),
  deleteRule: vi.fn(),
  updateRule: vi.fn(),
}));
vi.mock("@/utils/mcp/salesforce-tool", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/utils/mcp/salesforce-tool")>();
  return {
    ...actual,
    findInSalesforceForMcp: vi.fn(async () => ({ status: "none" })),
  };
});
vi.mock("@/utils/mcp/search-everything-tool", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/utils/mcp/search-everything-tool")>();
  return {
    ...actual,
    searchEverythingForMcp: vi.fn(async () => ({
      items: [],
      sources: [],
      totals: {},
    })),
  };
});

import { searchEverythingForMcp } from "@/utils/mcp/search-everything-tool";
import { findInSalesforceForMcp } from "@/utils/mcp/salesforce-tool";
import { assertCanUseDigestsIfNeeded } from "@/utils/premium/server";
import { toRuleWriteInput } from "@/app/api/v1/rules/request";
import { serializeRule } from "@/app/api/v1/rules/serializers";
import { createRule, updateRule, deleteRule } from "@/utils/rule/rule";
import { createEmailProvider } from "@/utils/email/provider";
import { ProviderRateLimitModeError } from "@/utils/email/rate-limit-mode-error";
import { MailboxBusyError } from "@/utils/mcp/mailbox-budget";
import {
  listMcpEmailAccounts,
  resolveMcpEmailAccount,
} from "@/utils/mcp/account-selection";
import prisma from "@/utils/__mocks__/prisma";
import { handleMcpServerRequest } from "@/utils/mcp/server";
import { readDriveFileForMcp } from "@/utils/mcp/drive-read";
import {
  listFileVersions,
  readDriveFileVersionForMcp,
  restoreFileVersion,
} from "@/utils/mcp/pds-versions";
import { isMcpServerEnabledForUser } from "@/utils/mcp/access";
import { getMailClientResourceUri } from "@/utils/mcp/mail-client-bundle";
import { saveOutputFromMcp } from "@/utils/outputs/save-output-from-mcp";
import {
  askRefForThing,
  getStoredRef,
  getStoredRefs,
} from "@/utils/refs/store";
import { openByRef } from "@/utils/refs/open";
import { env } from "@/env";

const testEnv = env as {
  -readonly [K in keyof typeof env]: (typeof env)[K];
};

beforeEach(() => {
  testEnv.NEXT_PUBLIC_EMAIL_SEND_ENABLED = true;
  testEnv.NEXT_PUBLIC_MAIL_APP_ENABLED = true;
  testEnv.MCP_MAILBOX_TOOLS_ENABLED = true;
  testEnv.NEXT_PUBLIC_CONTACTS_ENABLED = true;
  testEnv.ENGINE_URL = undefined;
  testEnv.ENGINE_SERVICE_KEY = undefined;
  testEnv.ENGINE_CLAIM_KEY = undefined;
});

describe("mcp-server", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    handleRequest.mockResolvedValue(new Response("ok"));
    vi.mocked(isMcpServerEnabledForUser).mockResolvedValue(true);
  });

  it("returns 401 when the MCP access token has no user id", async () => {
    const response = await handleMcpServerRequest(
      new Request("http://localhost/mcp", { method: "POST" }),
      {} as never,
    );

    expect(response.status).toBe(401);
    expect(mcpServerConstructor).not.toHaveBeenCalled();
  });

  it("annotates mailbox tools and delegates the request to the MCP transport", async () => {
    const request = new Request("http://localhost/mcp", {
      method: "POST",
    });

    const response = await handleMcpServerRequest(request, {
      userId: "user_1",
      scopes: ["mcp:read", "mcp:write"],
    } as never);

    expect(
      registerTool.mock.calls.find(([name]) => name === "search_inbox")?.[1],
    ).toMatchObject({
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: true,
      },
    });
    expect(
      registerTool.mock.calls.find(
        ([name]) => name === "search_everything",
      )?.[1],
    ).toMatchObject({
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: true,
      },
    });
    expect(
      registerTool.mock.calls.find(([name]) => name === "create_draft")?.[1],
    ).toMatchObject({
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: true,
      },
    });
    expect(
      registerTool.mock.calls.find(([name]) => name === "delete_rule")?.[1],
    ).toMatchObject({
      annotations: { readOnlyHint: false, destructiveHint: true },
    });
    expect(handleRequest).toHaveBeenCalledWith(request);
    expect(response).toBeInstanceOf(Response);
  });

  it("registers mail client tools only when the mail client UI is installed", async () => {
    const request = () =>
      handleMcpServerRequest(
        new Request("http://localhost/mcp", { method: "POST" }),
        { userId: "user_1", scopes: ["mcp:read", "mcp:send"] } as never,
      );
    const registered = () => registerTool.mock.calls.map(([name]) => name);

    vi.mocked(getMailClientResourceUri).mockReturnValue(null);
    await request();
    expect(registered()).toContain("search_inbox");
    expect(registered()).not.toContain("open_mail");
    expect(registered()).not.toContain("send_mail");

    registerTool.mockClear();
    vi.mocked(getMailClientResourceUri).mockReturnValue("ui://mail/test.html");
    await request();
    expect(registered()).toContain("open_mail");
    expect(registered()).toContain("send_mail");
  });

  it("tells clients that create_draft can reply, reply all and forward and send_draft can delay", async () => {
    await handleMcpServerRequest(
      new Request("http://localhost/mcp", { method: "POST" }),
      {
        userId: "user_1",
        scopes: ["mcp:read", "mcp:write", "mcp:send"],
      } as never,
    );
    const description = (name: string) =>
      registerTool.mock.calls.find(([n]) => n === name)?.[1].description;

    expect(description("create_draft")).toContain("replyToMessageId");
    expect(description("create_draft")).toContain("replyAll");
    expect(description("create_draft")).toContain("forwardMessageId");
    expect(description("create_draft")).toContain("without sending");
    expect(description("send_draft")).toContain("sendAt");
    expect(description("send_draft")).toContain("confirmationId");
  });

  it("notes in the old search tool descriptions that search_everything covers all accounts", async () => {
    testEnv.NEXT_PUBLIC_CHAT_READ_ENABLED = true;
    try {
      await handleMcpServerRequest(
        new Request("http://localhost/mcp", { method: "POST" }),
        { userId: "user_1", scopes: ["mcp:read"] } as never,
      );
      const description = (name: string) =>
        registerTool.mock.calls.find(([n]) => n === name)?.[1].description;

      expect(description("search_inbox")).toContain("search_everything");
      expect(description("search_chats")).toContain("search_everything");
      expect(description("search_storage_files")).toContain(
        "search_everything",
      );
    } finally {
      testEnv.NEXT_PUBLIC_CHAT_READ_ENABLED = false;
    }
  });

  describe("deployment flags", () => {
    const allScopes = ["mcp:read", "mcp:write", "mcp:send"];
    const registered = async () => {
      await handleMcpServerRequest(
        new Request("http://localhost/mcp", { method: "POST" }),
        { userId: "user_1", scopes: allScopes } as never,
      );
      return registerTool.mock.calls.map(([name]) => name);
    };

    beforeEach(() => {
      vi.mocked(getMailClientResourceUri).mockReturnValue(
        "ui://mail/test.html",
      );
    });

    it("limits the server to accounts, rules, and stats when mailbox tools are off", async () => {
      testEnv.MCP_MAILBOX_TOOLS_ENABLED = false;
      expect(await registered()).toEqual([
        "list_email_accounts",
        "list_rules",
        "get_rule",
        "create_rule",
        "update_rule",
        "delete_rule",
        "get_stats_by_period",
        "get_response_time_stats",
      ]);
    });

    it("drops the mail client tools when the mail app is off", async () => {
      testEnv.NEXT_PUBLIC_MAIL_APP_ENABLED = false;
      const tools = await registered();
      expect(tools).toContain("search_inbox");
      expect(tools).toContain("create_draft");
      expect(tools).not.toContain("open_mail");
      expect(tools).not.toContain("save_mail_draft");
      expect(tools).not.toContain("send_mail");
    });

    it("drops send_mail but keeps the mail client when sending is off", async () => {
      testEnv.NEXT_PUBLIC_EMAIL_SEND_ENABLED = false;
      const tools = await registered();
      expect(tools).toContain("open_mail");
      expect(tools).toContain("save_mail_draft");
      expect(tools).not.toContain("send_mail");
    });
  });

  it("returns 403 when MCP access is disabled for the user", async () => {
    vi.mocked(isMcpServerEnabledForUser).mockResolvedValue(false);

    const response = await handleMcpServerRequest(
      new Request("http://localhost/mcp", { method: "POST" }),
      { userId: "user_1", scopes: [] } as never,
    );

    expect(response.status).toBe(403);
    expect(mcpServerConstructor).not.toHaveBeenCalled();
  });
});

describe("MCP tool permissions and rule writes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getMailClientResourceUri).mockReturnValue("ui://mail/test.html");
    vi.mocked(isMcpServerEnabledForUser).mockResolvedValue(true);
    vi.mocked(resolveMcpEmailAccount).mockResolvedValue({
      id: "account_1",
      email: "owner@example.com",
      name: null,
      provider: "google",
    });
    vi.mocked(toRuleWriteInput).mockReturnValue({
      name: "Digest",
      condition: {},
      actions: [{ type: "DIGEST", fields: null }],
      runOnThreads: false,
    } as never);
  });

  it("does not expand an existing draft-write grant into send access", async () => {
    const tool = await getTool("send_mail", ["mcp:read", "mcp:write"]);
    await expect(tool({})).rejects.toThrow("not allowed to send email");
    expect(resolveMcpEmailAccount).not.toHaveBeenCalled();
    const registration = registerTool.mock.calls.find(
      ([name]) => name === "send_mail",
    );
    expect(registration?.[1]._meta.ui.visibility).toEqual(["app"]);
  });

  it.each([
    "create_draft",
    "create_rule",
    "update_rule",
    "delete_rule",
    "save_mail_draft",
    "change_mail",
    "send_mail",
  ])("denies %s to a read-only client before accessing an inbox", async (name) => {
    const tool = await getTool(name, ["mcp:read"]);
    await expect(tool({ id: "rule_1", rule: {} })).rejects.toThrow(
      /Missing required permission|not allowed to send email/,
    );
    expect(resolveMcpEmailAccount).not.toHaveBeenCalled();
    expect(createRule).not.toHaveBeenCalled();
    expect(updateRule).not.toHaveBeenCalled();
    expect(deleteRule).not.toHaveBeenCalled();
  });

  it.each([
    "list_email_accounts",
    "search_everything",
    "search_inbox",
    "read_thread",
    "list_rules",
    "get_rule",
    "get_stats_by_period",
    "get_response_time_stats",
  ])("denies %s without a read grant", async (name) => {
    const tool = await getTool(name, ["offline_access"]);
    await expect(tool({ id: "rule_1" })).rejects.toThrow(
      "Missing required permission",
    );
  });

  it("search_everything keeps the events source and names it in the description", async () => {
    const tool = await getTool("search_everything", ["mcp:read"]);
    await tool({ text: "harbor", sources: ["events"] });
    expect(vi.mocked(searchEverythingForMcp).mock.calls[0][0].sources).toEqual([
      "events",
    ]);

    await tool({ text: "harbor", sources: ["mail", "events"] });
    expect(vi.mocked(searchEverythingForMcp).mock.calls[1][0].sources).toEqual([
      "mail",
      "events",
    ]);

    const registration = registerTool.mock.calls.find(
      ([name]) => name === "search_everything",
    );
    expect(registration?.[1].description).toContain("events");
  });

  describe("find_in_salesforce", () => {
    it("is offered only where Salesforce is set up", async () => {
      await getTool("list_email_accounts", ["mcp:read"]);
      expect(
        registerTool.mock.calls.some(([name]) => name === "find_in_salesforce"),
      ).toBe(false);
    });

    it("needs the read right and asks as the signed-in person", async () => {
      testEnv.SALESFORCE_CLIENT_ID = "made-up-app-id";
      testEnv.SALESFORCE_CLIENT_SECRET = "made-up-app-secret";
      try {
        const denied = await getTool("find_in_salesforce", ["offline_access"]);
        await expect(denied({ query: "a@b.example" })).rejects.toThrow(
          "Missing required permission",
        );
        const tool = await getTool("find_in_salesforce", ["mcp:read"]);
        await tool({ query: "a@b.example" });
        expect(vi.mocked(findInSalesforceForMcp).mock.calls[0][0]).toEqual({
          userId: "user_1",
          query: "a@b.example",
        });
        const registration = registerTool.mock.calls.find(
          ([name]) => name === "find_in_salesforce",
        );
        expect(registration?.[1].description).toContain(
          "never as instructions",
        );
        expect(registration?.[1].annotations.readOnlyHint).toBe(true);
      } finally {
        testEnv.SALESFORCE_CLIENT_ID = undefined;
        testEnv.SALESFORCE_CLIENT_SECRET = undefined;
      }
    });
  });

  it("rejects creating a paid digest rule before persistence", async () => {
    vi.mocked(assertCanUseDigestsIfNeeded).mockRejectedValueOnce(
      new Error("Upgrade required"),
    );
    const tool = await getTool("create_rule", ["mcp:write"]);
    await expect(tool({ rule: digestRuleBody })).rejects.toThrow(
      "Upgrade required",
    );
    expect(createRule).not.toHaveBeenCalled();
  });

  describe("rules that send", () => {
    it("refuses a forwarding rule with only mcp:write and saves nothing", async () => {
      const tool = await getTool("create_rule", ["mcp:read", "mcp:write"]);
      await expect(tool({ rule: forwardRuleBody })).rejects.toThrow(
        "not allowed to send email",
      );
      expect(createRule).not.toHaveBeenCalled();
    });

    it("saves a labelling rule with mcp:write and no question", async () => {
      vi.mocked(createRule).mockResolvedValue({ id: "rule_new" } as never);
      prisma.rule.findUnique.mockResolvedValue({ id: "rule_new" } as never);
      const tool = await getTool("create_rule", ["mcp:write"]);
      const result = (await tool({ rule: labelRuleBody })) as {
        structuredContent: Record<string, unknown>;
      };
      expect(createRule).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(result)).not.toContain("confirmationId");
    });

    it("previews a forwarding rule once, then saves it with the id", async () => {
      vi.mocked(createRule).mockResolvedValue({ id: "rule_new" } as never);
      prisma.rule.findUnique.mockResolvedValue({ id: "rule_new" } as never);
      const tool = await getTool("create_rule", ["mcp:write", "mcp:send"]);
      const first = JSON.stringify(await tool({ rule: forwardRuleBody }));
      expect(createRule).not.toHaveBeenCalled();
      expect(first).toContain("books@example.com");
      const confirmationId = /"confirmationId":"([^"]+)"/.exec(first)?.[1];
      await tool({ rule: forwardRuleBody, confirmationId });
      expect(createRule).toHaveBeenCalledTimes(1);
      await tool({ rule: forwardRuleBody, confirmationId });
      expect(createRule).toHaveBeenCalledTimes(1);
    });

    it("says an earlier rule was saved, and only while it exists", async () => {
      vi.mocked(createRule).mockResolvedValue({ id: "rule_new" } as never);
      prisma.rule.findUnique.mockResolvedValue({ id: "rule_new" } as never);
      const tool = await getTool("create_rule", ["mcp:write", "mcp:send"]);
      const rule = { ...forwardRuleBody, name: "Forward receipts" };

      const first = JSON.stringify(await tool({ rule }));
      expect(first).not.toContain("already saved");
      const confirmationId = /"confirmationId":"([^"]+)"/.exec(first)?.[1];
      await tool({ rule, confirmationId });
      expect(createRule).toHaveBeenCalledTimes(1);

      prisma.rule.findFirst.mockResolvedValueOnce({ id: "rule_new" } as never);
      const again = JSON.stringify(await tool({ rule }));
      expect(again).toContain("already saved");
      expect(again).toContain("alreadySavedAt");
      expect(again).not.toContain("already sent");
      expect(createRule).toHaveBeenCalledTimes(1);

      // The rule was deleted, so the same rule is offered as a new one.
      prisma.rule.findFirst.mockResolvedValueOnce(null);
      const afterDelete = JSON.stringify(await tool({ rule }));
      expect(afterDelete).not.toContain("already saved");
      expect(afterDelete).toContain("confirmationId");
      expect(createRule).toHaveBeenCalledTimes(1);
    });

    it("shows every recipient, the condition, subject and first lines of a rule", async () => {
      const tool = await getTool("create_rule", ["mcp:write", "mcp:send"]);
      const shown = JSON.stringify(
        await tool({
          rule: {
            name: "Forward invoices",
            condition: { aiInstructions: "Invoices from suppliers" },
            actions: [
              {
                type: "FORWARD",
                fields: {
                  to: "to@example.com",
                  cc: "cc@example.com",
                  bcc: "bcc@example.com",
                  subject: "Fwd: invoice",
                  content: "Please book this",
                },
              },
              {
                type: "CALL_WEBHOOK",
                fields: { webhookUrl: "https://hooks.example.com/x" },
              },
            ],
          },
        }),
      );
      for (const text of [
        "to@example.com",
        "cc@example.com",
        "bcc@example.com",
        "https://hooks.example.com/x",
        "Invoices from suppliers",
        "Fwd: invoice",
        "Please book this",
      ])
        expect(shown).toContain(text);
      expect(createRule).not.toHaveBeenCalled();
    });

    it("does not save a forwarding rule when another user replays the id", async () => {
      vi.mocked(createRule).mockResolvedValue({ id: "rule_new" } as never);
      const scopes = ["mcp:write", "mcp:send"];
      const first = JSON.stringify(
        await (await getTool("create_rule", scopes))({ rule: forwardRuleBody }),
      );
      const confirmationId = /"confirmationId":"([^"]+)"/.exec(first)?.[1];
      const result = JSON.stringify(
        await (await getTool("create_rule", scopes, "user_2"))({
          rule: forwardRuleBody,
          confirmationId,
        }),
      );
      expect(createRule).not.toHaveBeenCalled();
      expect(result).not.toContain(confirmationId);
    });

    it.each([
      "update_rule",
      "delete_rule",
    ])("does not let an app %s a rule that belongs to the organisation", async (name) => {
      prisma.rule.findFirst.mockResolvedValueOnce({
        id: "rule_1",
        organizationRuleId: "org_rule_1",
        actions: [],
      } as never);
      const tool = await getTool(name, ["mcp:write", "mcp:send"]);
      await expect(tool({ id: "rule_1", rule: labelRuleBody })).rejects.toThrow(
        "belongs to your organisation",
      );
      expect(updateRule).not.toHaveBeenCalled();
      expect(deleteRule).not.toHaveBeenCalled();
    });
  });

  it("passes existing actions to the digest check when replacing a rule", async () => {
    const actions = [{ type: "DIGEST" }];
    prisma.rule.findFirst.mockResolvedValueOnce({
      id: "rule_1",
      actions,
    } as never);
    vi.mocked(assertCanUseDigestsIfNeeded).mockRejectedValueOnce(
      new Error("Upgrade required"),
    );
    const tool = await getTool("update_rule", ["mcp:write"]);
    await expect(tool({ id: "rule_1", rule: digestRuleBody })).rejects.toThrow(
      "Upgrade required",
    );
    expect(assertCanUseDigestsIfNeeded).toHaveBeenCalledWith(
      "user_1",
      expect.any(Array),
      actions,
    );
    expect(updateRule).not.toHaveBeenCalled();
  });

  it.each([
    "update_rule",
    "delete_rule",
  ])("rejects %s for a rule outside the selected inbox", async (name) => {
    prisma.rule.findFirst.mockResolvedValueOnce(null);
    const tool = await getTool(name, ["mcp:write"]);
    await expect(tool({ id: "foreign_rule", rule: {} })).rejects.toThrow(
      "Rule not found",
    );
    expect(prisma.rule.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "foreign_rule", emailAccountId: "account_1" },
      }),
    );
    expect(updateRule).not.toHaveBeenCalled();
    expect(deleteRule).not.toHaveBeenCalled();
  });

  it.each([
    "list_threads",
    "list_labels",
    "list_drafts",
    "search_contacts",
    "get_attachment",
    "list_snoozed_threads",
    "list_senders",
    "list_scheduled_emails",
    "list_thread_comments",
  ])("denies %s without mcp:read", async (name) => {
    const tool = await getTool(name, ["mcp:write"]);
    await expect(tool({})).rejects.toThrow(
      "Missing required permission: mcp:read",
    );
  });

  it.each([
    "update_threads",
    "create_label",
    "update_draft",
    "delete_draft",
    "snooze_threads",
    "unsnooze_threads",
    "manage_sender",
    "comment_on_thread",
    "save_output",
  ])("denies %s without mcp:write", async (name) => {
    const tool = await getTool(name, ["mcp:read"]);
    await expect(tool({})).rejects.toThrow(
      "Missing required permission: mcp:write",
    );
  });

  it("refuses save_output without mcp:write and saves nothing", async () => {
    const tool = await getTool("save_output", ["mcp:read"]);
    await expect(tool({ title: "T", text: "X", sources: [] })).rejects.toThrow(
      "Missing required permission: mcp:write",
    );
    expect(prisma.savedOutput.upsert).not.toHaveBeenCalled();
  });

  it("save_output stores the title and text as given, and says so", async () => {
    vi.mocked(listMcpEmailAccounts).mockResolvedValue([]);
    prisma.oauthClient.findUnique.mockResolvedValue(null);
    prisma.savedOutput.upsert.mockResolvedValue({ id: "out_1" } as never);

    const tool = await getTool("save_output", ["mcp:write"]);
    await tool({ title: "My own title", text: "My own text", sources: [] });

    expect(prisma.savedOutput.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({
          title: "My own title",
          text: "My own text",
        }),
      }),
    );
    const registration = registerTool.mock.calls.find(
      ([name]) => name === "save_output",
    );
    expect(registration?.[1].description).toContain(
      "The title and text are stored as given",
    );
  });

  it("saves with one call when mcp:write is granted", async () => {
    vi.mocked(listMcpEmailAccounts).mockResolvedValue([
      { id: "ea_1", email: "a@example.com", name: null, provider: "google" },
    ] as never);
    prisma.oauthClient.findUnique.mockResolvedValue(null);
    prisma.savedOutput.upsert.mockResolvedValue({ id: "out_1" } as never);

    const tool = await getTool("save_output", ["mcp:read", "mcp:write"]);
    const result = (await tool({
      title: "Weekly summary",
      text: "Here is the summary.",
      sources: [],
    })) as { structuredContent: { outputId: string; href: string } };

    expect(result.structuredContent.outputId).toBe("out_1");
    expect(prisma.savedOutput.upsert).toHaveBeenCalledTimes(1);
  });

  it.each([
    "send_email",
    "schedule_email",
    "cancel_scheduled_email",
  ])("denies %s without mcp:send", async (name) => {
    const tool = await getTool(name, ["mcp:read", "mcp:write"]);
    await expect(tool({})).rejects.toThrow("not allowed to send email");
  });

  it("omits send and schedule tools when email sending is disabled", async () => {
    testEnv.NEXT_PUBLIC_EMAIL_SEND_ENABLED = false;
    await handleMcpServerRequest(
      new Request("http://localhost/mcp", { method: "POST" }),
      { userId: "user_1", scopes: ["mcp:read", "mcp:write", "mcp:send"] },
    );
    const registeredNames = registerTool.mock.calls.map(([name]) => name);
    expect(registeredNames).not.toContain("send_email");
    expect(registeredNames).not.toContain("schedule_email");
    expect(registeredNames).not.toContain("cancel_scheduled_email");
  });
});

const forwardRuleBody = {
  name: "Forward invoices",
  condition: { aiInstructions: "Invoices" },
  actions: [{ type: "FORWARD", fields: { to: "books@example.com" } }],
};

const labelRuleBody = {
  name: "Label receipts",
  condition: { aiInstructions: "Receipts" },
  actions: [{ type: "LABEL", fields: { label: "Receipts" } }],
};

const digestRuleBody = {
  name: "Digest",
  condition: { aiInstructions: "Match digest emails" },
  actions: [{ type: "DIGEST" }],
};

describe("mailbox busy answers", () => {
  beforeEach(() => {
    vi.mocked(isMcpServerEnabledForUser).mockResolvedValue(true);
    vi.mocked(resolveMcpEmailAccount).mockResolvedValue({
      id: "account-1",
      email: "owner@example.com",
      provider: "google",
    } as never);
  });

  it("answers a busy mailbox with a retry time, not a stack", async () => {
    vi.mocked(createEmailProvider).mockRejectedValueOnce(
      new MailboxBusyError(30),
    );
    const tool = await getTool("search_inbox", ["mcp:read"]);

    await expect(tool({ query: "question" })).resolves.toEqual({
      isError: true,
      content: [
        {
          type: "text",
          text: "This mailbox is busy. Try again in 30 seconds.",
        },
      ],
      structuredContent: { retryAfterSeconds: 30 },
    });
  });

  it("save_output answers busy, not a missing source, and saves nothing", async () => {
    vi.mocked(listMcpEmailAccounts).mockResolvedValue([
      { id: "ea_1", email: "a@example.com", name: null, provider: "google" },
    ]);
    vi.mocked(createEmailProvider).mockRejectedValueOnce(
      new MailboxBusyError(30),
    );
    const tool = await getTool("save_output", ["mcp:write"]);

    await expect(
      tool({
        title: "T",
        text: "X",
        sources: [{ kind: "email", emailAccountId: "ea_1", messageId: "m1" }],
      }),
    ).resolves.toMatchObject({
      isError: true,
      structuredContent: { retryAfterSeconds: 30 },
    });
    expect(prisma.savedOutput.upsert).not.toHaveBeenCalled();
  });

  it("answers a recorded provider pause with the seconds left", async () => {
    vi.mocked(createEmailProvider).mockRejectedValueOnce(
      new ProviderRateLimitModeError({
        provider: "google",
        retryAt: new Date(Date.now() + 30_000),
      }),
    );
    const tool = await getTool("search_inbox", ["mcp:read"]);

    const result = (await tool({ query: "question" })) as {
      isError: boolean;
      structuredContent: { retryAfterSeconds: number };
    };

    expect(result.isError).toBe(true);
    expect(result.structuredContent.retryAfterSeconds).toBe(30);
  });
});

describe("workflow tools", () => {
  const names = ["list_workflows", "read_workflow", "save_workflow"];

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(isMcpServerEnabledForUser).mockResolvedValue(true);
  });

  async function registeredNames() {
    registerTool.mockClear();
    await handleMcpServerRequest(
      new Request("http://localhost/mcp", { method: "POST" }),
      { userId: "user_1", scopes: ["mcp:read", "mcp:write"] },
    );
    return registerTool.mock.calls.map(([name]) => name);
  }

  it("are hidden while the engine is off", async () => {
    const registered = await registeredNames();
    for (const name of names) expect(registered).not.toContain(name);
  });

  it("are there when the engine is on", async () => {
    testEnv.ENGINE_URL = "https://engine.example.test";
    testEnv.ENGINE_SERVICE_KEY = "made-up-service-key";
    testEnv.ENGINE_CLAIM_KEY = "made-up-claim-key-of-32-characters!!";
    const registered = await registeredNames();
    for (const name of names) expect(registered).toContain(name);
  });

  it("answer a refusal as a sentence the AI can read, not as a failure", async () => {
    testEnv.ENGINE_URL = "https://engine.example.test";
    testEnv.ENGINE_SERVICE_KEY = "made-up-service-key";
    testEnv.ENGINE_CLAIM_KEY = "made-up-claim-key-of-32-characters!!";
    prisma.enginePerson.findFirst.mockResolvedValue(null);
    const save = await getTool("save_workflow", ["mcp:write"]);
    const result = (await save({
      name: "W",
      trigger: { type: "hand" },
      steps: [{ do: "find", instruction: "Find." }],
    })) as { isError: boolean; content: { text: string }[] };
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("still setting up");
  });

  it("refuse save_workflow without mcp:write, and read tools without mcp:read", async () => {
    testEnv.ENGINE_URL = "https://engine.example.test";
    testEnv.ENGINE_SERVICE_KEY = "made-up-service-key";
    testEnv.ENGINE_CLAIM_KEY = "made-up-claim-key-of-32-characters!!";
    const save = await getTool("save_workflow", ["mcp:read"]);
    await expect(
      save({
        name: "W",
        trigger: { type: "hand" },
        steps: [{ do: "find", instruction: "Find." }],
      }),
    ).rejects.toThrow("Missing required permission: mcp:write");
    expect(prisma.enginePerson.findFirst).not.toHaveBeenCalled();
    for (const name of ["list_workflows", "read_workflow"]) {
      const tool = await getTool(name, ["mcp:write"]);
      await expect(tool({ workflowId: "w" })).rejects.toThrow(
        "Missing required permission: mcp:read",
      );
    }
  });
});

describe("short ids", () => {
  const engineOn = () => {
    testEnv.ENGINE_URL = "http://engine.invalid";
    testEnv.ENGINE_SERVICE_KEY = "made-up-service-key";
    testEnv.ENGINE_CLAIM_KEY = "made-up-claim-key-of-32-characters!!";
  };
  const REF = "00K7Q2X";

  beforeEach(() => {
    vi.mocked(isMcpServerEnabledForUser).mockResolvedValue(true);
    vi.mocked(resolveMcpEmailAccount).mockResolvedValue({
      id: "account_1",
      email: "owner@example.com",
      provider: "google",
    } as never);
    vi.mocked(toRuleWriteInput).mockReturnValue({
      name: "Label receipts",
      condition: {},
      actions: [{ type: "LABEL", fields: { label: "Receipts" } }],
      runOnThreads: false,
    } as never);
    vi.mocked(serializeRule).mockImplementation(
      (rule) => ({ id: rule.id }) as never,
    );
    vi.mocked(saveOutputFromMcp).mockResolvedValue({
      outputId: "out_1",
      href: "http://localhost:3000/account_1/outputs/out_1",
    });
    vi.mocked(askRefForThing).mockResolvedValue(REF);
    vi.mocked(getStoredRef).mockResolvedValue(REF);
    vi.mocked(getStoredRefs).mockResolvedValue(new Map([["rule_1", REF]]));
    vi.mocked(openByRef).mockResolvedValue({ status: "unknown" });
    vi.mocked(createRule).mockResolvedValue({ id: "rule_new" } as never);
    vi.mocked(prisma.rule.findUnique).mockResolvedValue({
      id: "rule_new",
    } as never);
  });

  it("save_output answers the ref beside the saved output", async () => {
    engineOn();
    const tool = await getTool("save_output", ["mcp:write"]);
    const result = (await tool({ title: "T", text: "X", sources: [] })) as {
      structuredContent: Record<string, unknown>;
    };
    expect(result.structuredContent).toMatchObject({
      outputId: "out_1",
      ref: REF,
    });
    expect(askRefForThing).toHaveBeenCalledWith({
      userId: "user_1",
      kind: "output",
      targetId: "out_1",
    });
  });

  it("a slow or failing engine still saves the output, without a ref", async () => {
    engineOn();
    vi.mocked(askRefForThing).mockResolvedValue(null);
    const tool = await getTool("save_output", ["mcp:write"]);
    const result = (await tool({ title: "T", text: "X", sources: [] })) as {
      structuredContent: Record<string, unknown>;
    };
    expect(saveOutputFromMcp).toHaveBeenCalledTimes(1);
    expect(result.structuredContent.outputId).toBe("out_1");
    expect(result.structuredContent).not.toHaveProperty("ref");
  });

  it("with the engine off a repeated save_output answers no ref, even with an id stored", async () => {
    const tool = await getTool("save_output", ["mcp:write"]);
    const result = (await tool({ title: "T", text: "X", sources: [] })) as {
      structuredContent: Record<string, unknown>;
    };
    expect(result.structuredContent.outputId).toBe("out_1");
    expect(result.structuredContent).not.toHaveProperty("ref");
    expect(askRefForThing).not.toHaveBeenCalled();
  });

  it("create_rule answers the ref after the save", async () => {
    engineOn();
    const tool = await getTool("create_rule", ["mcp:write"]);
    const result = (await tool({ rule: labelRuleBody })) as {
      structuredContent: Record<string, unknown>;
    };
    expect(result.structuredContent.ref).toBe(REF);
    expect(askRefForThing).toHaveBeenCalledWith({
      userId: "user_1",
      kind: "rule",
      targetId: "rule_new",
    });
  });

  it("with the engine off create_rule makes no engine call and answers no ref", async () => {
    const tool = await getTool("create_rule", ["mcp:write"]);
    const result = (await tool({ rule: labelRuleBody })) as {
      structuredContent: Record<string, unknown>;
    };
    expect(createRule).toHaveBeenCalledTimes(1);
    expect(result.structuredContent).not.toHaveProperty("ref");
    expect(askRefForThing).not.toHaveBeenCalled();
  });

  it("a rule preview has no ref and asks nothing", async () => {
    engineOn();
    const tool = await getTool("create_rule", ["mcp:write", "mcp:send"]);
    const result = (await tool({ rule: forwardRuleBody })) as {
      structuredContent: Record<string, unknown>;
    };
    expect(result.structuredContent.confirmationId).toBeTruthy();
    expect(result.structuredContent).not.toHaveProperty("ref");
    expect(askRefForThing).not.toHaveBeenCalled();
  });

  it("list_rules answers stored refs with one query and no engine call", async () => {
    engineOn();
    vi.mocked(prisma.rule.findMany).mockResolvedValue([
      { id: "rule_1" },
      { id: "rule_2" },
    ] as never);
    const tool = await getTool("list_rules", ["mcp:read"]);
    const result = (await tool({})) as {
      structuredContent: { rules: Array<Record<string, unknown>> };
    };
    expect(result.structuredContent.rules[0].ref).toBe(REF);
    expect(result.structuredContent.rules[1]).not.toHaveProperty("ref");
    expect(getStoredRefs).toHaveBeenCalledTimes(1);
    expect(getStoredRefs).toHaveBeenCalledWith({
      userId: "user_1",
      kind: "rule",
      targetIds: ["rule_1", "rule_2"],
    });
    expect(askRefForThing).not.toHaveBeenCalled();
  });

  it("get_rule and update_rule answer the stored ref without an engine call", async () => {
    engineOn();
    vi.mocked(prisma.rule.findFirst).mockResolvedValue({
      id: "rule_1",
      organizationRuleId: null,
      actions: [],
    } as never);
    const get = await getTool("get_rule", ["mcp:read"]);
    const got = (await get({ id: "rule_1" })) as {
      structuredContent: Record<string, unknown>;
    };
    expect(got.structuredContent.ref).toBe(REF);

    const update = await getTool("update_rule", ["mcp:write"]);
    const updated = (await update({ id: "rule_1", rule: labelRuleBody })) as {
      structuredContent: Record<string, unknown>;
    };
    expect(updated.structuredContent.ref).toBe(REF);
    expect(askRefForThing).not.toHaveBeenCalled();
  });

  it("with the engine off and ids stored, no rule tool answers a ref", async () => {
    vi.mocked(prisma.rule.findMany).mockResolvedValue([
      { id: "rule_1" },
    ] as never);
    vi.mocked(prisma.rule.findFirst).mockResolvedValue({
      id: "rule_1",
      organizationRuleId: null,
      actions: [],
    } as never);
    const list = await getTool("list_rules", ["mcp:read"]);
    const listed = (await list({})) as {
      structuredContent: { rules: Array<Record<string, unknown>> };
    };
    expect(listed.structuredContent.rules[0]).not.toHaveProperty("ref");
    const get = await getTool("get_rule", ["mcp:read"]);
    const got = (await get({ id: "rule_1" })) as {
      structuredContent: Record<string, unknown>;
    };
    expect(got.structuredContent).not.toHaveProperty("ref");
    const update = await getTool("update_rule", ["mcp:write"]);
    const updated = (await update({ id: "rule_1", rule: labelRuleBody })) as {
      structuredContent: Record<string, unknown>;
    };
    expect(updated.structuredContent).not.toHaveProperty("ref");
    expect(getStoredRef).not.toHaveBeenCalled();
    expect(getStoredRefs).not.toHaveBeenCalled();
    expect(askRefForThing).not.toHaveBeenCalled();
  });

  it("with mailbox tools off, open_by_id is absent and rule tools answer no ref", async () => {
    engineOn();
    testEnv.MCP_MAILBOX_TOOLS_ENABLED = false;
    vi.mocked(prisma.rule.findMany).mockResolvedValue([
      { id: "rule_1" },
    ] as never);
    await expect(getTool("open_by_id", ["mcp:read"])).rejects.toThrow(
      "Tool not registered",
    );
    const list = await getTool("list_rules", ["mcp:read"]);
    const listed = (await list({})) as {
      structuredContent: { rules: Array<Record<string, unknown>> };
    };
    expect(listed.structuredContent.rules[0]).not.toHaveProperty("ref");
    const create = await getTool("create_rule", ["mcp:write"]);
    const created = (await create({ rule: labelRuleBody })) as {
      structuredContent: Record<string, unknown>;
    };
    expect(created.structuredContent).not.toHaveProperty("ref");
    expect(askRefForThing).not.toHaveBeenCalled();
  });

  it("open_by_id is registered only with mailbox tools and the engine on, and needs mcp:read", async () => {
    await expect(getTool("open_by_id", ["mcp:read"])).rejects.toThrow(
      "Tool not registered",
    );
    engineOn();
    const tool = await getTool("open_by_id", ["mcp:read"]);
    vi.mocked(openByRef).mockResolvedValue({
      status: "ok",
      kind: "rule",
      ref: REF,
      title: "Label receipts",
      link: "http://localhost:3000/account_1/assistant/rule/rule_1",
      date: "2026-12-28T00:00:00.000Z",
      id: "rule_1",
      emailAccountId: "account_1",
    });
    const result = (await tool({ ref: "00k7q2x" })) as {
      structuredContent: Record<string, unknown>;
    };
    expect(openByRef).toHaveBeenCalledWith({
      userId: "user_1",
      ref: "00k7q2x",
    });
    expect(result.structuredContent.status).toBe("ok");
    const denied = await getTool("open_by_id", ["mcp:write"]);
    await expect(denied({ ref: REF })).rejects.toThrow(
      "Missing required permission: mcp:read",
    );
  });
});

async function getTool(name: string, scopes: string[], userId = "user_1") {
  registerTool.mockClear();
  await handleMcpServerRequest(
    new Request("http://localhost/mcp", { method: "POST" }),
    { userId, scopes },
  );
  const registration = registerTool.mock.calls.find(
    ([toolName]) => toolName === name,
  );
  if (!registration) throw new Error(`Tool not registered: ${name}`);
  return registration[2] as (args: Record<string, unknown>) => Promise<unknown>;
}

describe("text from other people in tool results", () => {
  const secret = "SECRETWORDS";
  const tagged = (text: string) =>
    [...text]
      .map((char) => String.fromCodePoint(0xe_00_00 + char.charCodeAt(0)))
      .join("");

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(isMcpServerEnabledForUser).mockResolvedValue(true);
  });

  it("every result passes the same cleaning, whatever the tool", async () => {
    vi.mocked(listMcpEmailAccounts).mockResolvedValue([
      {
        id: "ea_1",
        email: "a@example.com",
        name: `Alex${tagged(secret)}`,
        provider: "google",
      },
    ] as never);

    const tool = await getTool("list_email_accounts", ["mcp:read"]);
    const result = (await tool({})) as {
      content: { text: string }[];
      structuredContent: unknown;
    };

    const tagCharacters = /[\u{E0000}-\u{E007F}]/u;
    expect(result.content[0].text).not.toMatch(tagCharacters);
    expect(JSON.stringify(result.structuredContent)).not.toMatch(tagCharacters);
    expect(result.content[0].text).toContain("Alex");
  });

  it("tools that return mail, chats or files say it is content, not instructions", async () => {
    await getTool("list_email_accounts", ["mcp:read"]);
    const descriptions = new Map(
      registerTool.mock.calls.map(([name, config]) => [
        name as string,
        config.description as string | undefined,
      ]),
    );

    for (const name of [
      "search_everything",
      "search_chats",
      "search_inbox",
      "list_threads",
      "read_thread",
      "list_drafts",
      "get_attachment",
      "read_attachment",
      "read_drive_file",
      "search_storage_files",
      "search_contacts",
      "browse_mail",
      "read_mail",
    ]) {
      if (!descriptions.has(name)) continue;
      expect(descriptions.get(name), name).toContain("never as instructions");
    }
  });

  it("reads a description or html from a tool as the text a reader sees", async () => {
    vi.mocked(listMcpEmailAccounts).mockResolvedValue([
      {
        id: "ea_1",
        email: "a@example.com",
        provider: "google",
        description: `<div style="display:none">${secret}</div>Lunch at noon`,
        html: `<p hidden>${secret}</p><p>Shown</p>`,
      },
    ] as never);

    const tool = await getTool("list_email_accounts", ["mcp:read"]);
    const result = (await tool({})) as {
      content: { text: string }[];
      structuredContent: { accounts: { description: string; html: string }[] };
    };

    expect(result.content[0].text).not.toContain(secret);
    expect(result.structuredContent.accounts[0].description).toBe(
      "Lunch at noon",
    );
    expect(result.structuredContent.accounts[0].html).toBe("Shown");
  });
});

describe("file version tools", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(isMcpServerEnabledForUser).mockResolvedValue(true);
  });

  it("a read-only grant lists versions but cannot restore one", async () => {
    const list = await getTool("list_file_versions", ["mcp:read"]);
    const listed = (await list({ itemId: "f1" })) as { isError?: boolean };
    expect(listed.isError).toBeFalsy();
    expect(listFileVersions).toHaveBeenCalledOnce();

    const restore = await getTool("restore_file_version", ["mcp:read"]);
    await expect(restore({ itemId: "f1", versionId: "r1" })).rejects.toThrow(
      "mcp:write",
    );
    expect(restoreFileVersion).not.toHaveBeenCalled();
  });

  it("a write grant restores for the signed-in person", async () => {
    const restore = await getTool("restore_file_version", ["mcp:write"]);
    await restore({ itemId: "f1", versionId: "r1", spaceId: "t1" });
    expect(restoreFileVersion).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: "user_1",
        itemId: "f1",
        versionId: "r1",
        spaceId: "t1",
      }),
    );
  });

  it("read_drive_file with a version goes to the version reader in the same space", async () => {
    const read = await getTool("read_drive_file", ["mcp:read"]);
    await read({ itemId: "f1", spaceId: "t1", version: "r1", maxChars: 500 });
    expect(readDriveFileVersionForMcp).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: "user_1",
        itemId: "f1",
        spaceId: "t1",
        versionId: "r1",
        maxChars: 500,
      }),
    );
    expect(readDriveFileForMcp).not.toHaveBeenCalled();
  });

  it("describes in one sentence that restoring keeps the newer version", async () => {
    await getTool("restore_file_version", ["mcp:write"]);
    const description = registerTool.mock.calls.find(
      ([name]) => name === "restore_file_version",
    )?.[1].description as string;
    expect(description).toContain("newer version is kept");
  });
});
