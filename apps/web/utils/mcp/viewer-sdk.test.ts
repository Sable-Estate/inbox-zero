import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTestLogger } from "@/__tests__/helpers";
import { env } from "@/env";
import { registerViewer, VIEWER_LIST_TOOLS } from "./viewer";
import { claudeViewerDomain } from "./viewer-host";
import { CONTENT_OF_OTHERS_NOTICE } from "./content-notice";

const RESOURCE = "ui://raven/viewer-sdk-test.html";

vi.mock("server-only", () => ({}));
vi.mock("@/utils/mcp/mail-client-bundle", () => ({
  getMailClientResourceUri: () => "ui://raven/viewer-sdk-test.html",
  mailClientSupportsTwoCallSend: () => true,
  readMailClientHtml: async () => "<!doctype html><title>viewer</title>",
}));
vi.mock("./viewer-data", async (importActual) => {
  const actual = await importActual<typeof import("./viewer-data")>();
  const rows = { rows: [], message: null, permissions: {}, appUrl: "" };
  return {
    ...actual,
    loadViewerInbox: vi.fn().mockResolvedValue({ threads: [] }),
    loadViewerMessages: vi.fn().mockResolvedValue(rows),
    loadViewerProjects: vi.fn().mockResolvedValue(rows),
    loadViewerConversation: vi
      .fn()
      .mockResolvedValue({ messages: [], status: "ok" }),
    changeViewerConversation: vi.fn().mockResolvedValue({
      conversationId: "c",
      status: "ok",
      unread: false,
      isDone: false,
    }),
  };
});
vi.mock("@/env", async (importActual) => {
  const actual = await importActual<typeof import("@/env")>();
  return { env: { ...actual.env } };
});

const session = { userId: "user", scopes: ["mcp:read"] };

/** The real SDK server and client, joined in memory, as a host talks to it. */
async function connect(
  request: Request,
  logger = createTestLogger(),
  scopes = session.scopes,
) {
  const server = new McpServer({ name: "raven-test", version: "1" });
  for (const name of VIEWER_LIST_TOOLS)
    server.registerTool(name, { description: name }, async () => ({
      content: [{ type: "text" as const, text: "[]" }],
    }));
  registerViewer(server, { userId: "user", scopes }, logger, request);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "host", version: "1" });
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  const read = async () => {
    const { contents } = await client.readResource({ uri: RESOURCE });
    return contents[0] as {
      mimeType?: string;
      _meta?: { ui?: Record<string, unknown> };
    };
  };
  return { client, read };
}

const asHost = (agent: string, url = "https://raven.test/mcp", headers = {}) =>
  new Request(url, { headers: { "user-agent": agent, ...headers } });

describe("the viewer on the real SDK server", () => {
  beforeEach(() => {
    Object.assign(env, {
      NEXT_PUBLIC_MAIL_APP_ENABLED: true,
      MCP_MAILBOX_TOOLS_ENABLED: true,
      NEXT_PUBLIC_BASE_URL: "https://raven.test",
      MCP_PUBLIC_ADDRESSES: "https://elite.raven.test",
    });
  });

  it("serves the viewer as an MCP App resource with no outside address", async () => {
    const { read } = await connect(asHost("curl/8"));
    const content = await read();
    expect(content.mimeType).toBe(RESOURCE_MIME_TYPE);
    expect(content._meta?.ui).toEqual({
      prefersBorder: false,
      csp: { connectDomains: [], resourceDomains: [] },
    });
  });

  it("names the Claude domain for Claude only", async () => {
    const claude = await connect(asHost("Claude-User"));
    expect((await claude.read())._meta?.ui?.domain).toBe(
      claudeViewerDomain("https://raven.test/mcp"),
    );
    expect((await claude.read())._meta?.ui?.csp).toEqual({
      connectDomains: [],
      resourceDomains: [],
    });
    for (const agent of ["openai-mcp/1.0.0", "curl/8"]) {
      const other = await connect(asHost(agent));
      expect((await other.read())._meta?.ui?.domain, agent).toBeUndefined();
    }
  });

  it("takes the domain from the public address the request came to, with one warning when it differs from the setting", async () => {
    const warn = vi.fn();
    const logger = { ...createTestLogger(), warn } as never;
    const request = () =>
      asHost("Claude-User", "http://127.0.0.1:3000/mcp", {
        "x-forwarded-host": "elite.raven.test",
        "x-forwarded-proto": "https",
      });
    const first = await connect(request(), logger);
    expect((await first.read())._meta?.ui?.domain).toBe(
      claudeViewerDomain("https://elite.raven.test/mcp"),
    );
    await connect(request(), logger);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("matches a listed public address by host when the proxy sends no protocol", async () => {
    const claude = await connect(
      asHost("Claude-User", "http://127.0.0.1:3000/mcp", {
        "x-forwarded-host": "elite.raven.test",
      }),
    );
    expect((await claude.read())._meta?.ui?.domain).toBe(
      claudeViewerDomain("https://elite.raven.test/mcp"),
    );
  });

  it("falls back to the setting for an address that is not ours, and warns once", async () => {
    const warn = vi.fn();
    const logger = { ...createTestLogger(), warn } as never;
    const request = () =>
      asHost("Claude-User", "http://127.0.0.1:3000/mcp", {
        "x-forwarded-host": "other.example.test",
        "x-forwarded-proto": "https",
      });
    const one = await connect(request(), logger);
    expect((await one.read())._meta?.ui?.domain).toBe(
      claudeViewerDomain("https://raven.test/mcp"),
    );
    await connect(request(), logger);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("does not warn when the request came to the setting's address", async () => {
    const warn = vi.fn();
    await connect(asHost("Claude-User"), {
      ...createTestLogger(),
      warn,
    } as never);
    expect(warn).not.toHaveBeenCalled();
  });

  it("shows the viewer on the list tools, as listed to a host", async () => {
    const { client } = await connect(asHost("curl/8"));
    const { tools } = await client.listTools();
    for (const name of VIEWER_LIST_TOOLS) {
      const tool = tools.find((item) => item.name === name);
      expect(
        (tool?._meta?.ui as { resourceUri?: string } | undefined)?.resourceUri,
        name,
      ).toBe(RESOURCE);
    }
    const open = tools.find((item) => item.name === "open_raven");
    expect((open?._meta?.ui as { resourceUri?: string }).resourceUri).toBe(
      RESOURCE,
    );
  });

  it("marks the answers of viewer-only tools that hold other people's text", async () => {
    const { client } = await connect(asHost("curl/8"));
    const write = await connect(asHost("curl/8"), createTestLogger(), [
      "mcp:read",
      "mcp:write",
    ]);
    const parts = async (
      name: string,
      args: Record<string, unknown> = {},
      caller = client,
    ) =>
      (
        (await caller.callTool({ name, arguments: args })) as {
          content: { text: string }[];
        }
      ).content.map((part) => part.text);
    expect(await parts("viewer_inbox")).toContain(CONTENT_OF_OTHERS_NOTICE);
    expect(await parts("viewer_messages")).toContain(CONTENT_OF_OTHERS_NOTICE);
    expect(
      await parts("viewer_conversation", {
        emailAccountId: "a",
        conversationId: "c",
      }),
    ).toContain(CONTENT_OF_OTHERS_NOTICE);
    expect(
      await parts(
        "viewer_conversation_action",
        { emailAccountId: "a", conversationId: "c", action: "read" },
        write.client,
      ),
    ).toContain(CONTENT_OF_OTHERS_NOTICE);
    expect(await parts("viewer_projects")).not.toContain(
      CONTENT_OF_OTHERS_NOTICE,
    );
    const { tools } = await client.listTools();
    const chunk = tools.find((tool) => tool.name === "viewer_file_chunk");
    expect(chunk?.description).toContain(CONTENT_OF_OTHERS_NOTICE);
    const share = tools.find((tool) => tool.name === "viewer_file_share");
    expect(share?.description).toMatch(/makes a share link/i);
    expect(share?.description).toMatch(/called again/i);
  });
});
