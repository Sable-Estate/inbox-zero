import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTestLogger } from "@/__tests__/helpers";
import { env } from "@/env";
import { registerViewer, VIEWER_LIST_TOOLS } from "./viewer";
import { claudeViewerDomain, detectViewerHost } from "./viewer-host";

vi.mock("server-only", () => ({}));
vi.mock("@/utils/mcp/mail-client-bundle", () => ({
  getMailClientResourceUri: () => "ui://raven/viewer-test.html",
  mailClientSupportsTwoCallSend: () => true,
  readMailClientHtml: vi.fn(),
}));
vi.mock("./viewer-data", async (importActual) => {
  const actual = await importActual<typeof import("./viewer-data")>();
  const rows = { rows: [], message: null, permissions: {}, appUrl: "" };
  return {
    ...actual,
    loadViewerProjects: vi.fn().mockResolvedValue({
      ...rows,
      rows: [
        {
          id: "p1",
          title: "Harbor lease",
          detail: "3",
          at: null,
          link: null,
          emailAccountId: "a",
        },
      ],
    }),
    loadViewerToday: vi
      .fn()
      .mockResolvedValue({ answer: [], meetings: [], waiting: [] }),
    loadViewerInbox: vi.fn().mockResolvedValue({ threads: [] }),
    loadViewerFiles: vi.fn().mockResolvedValue({ entries: [] }),
    loadViewerMessages: vi.fn().mockResolvedValue(rows),
  };
});
vi.mock("@/env", async (importActual) => {
  const actual = await importActual<typeof import("@/env")>();
  return { env: { ...actual.env } };
});

type Registered = {
  config: {
    title?: string;
    description?: string;
    annotations?: Record<string, unknown>;
    _meta?: { ui?: { resourceUri?: string; visibility?: string[] } };
  };
  handler: (args: unknown) => Promise<{
    content: { text: string }[];
    structuredContent?: Record<string, unknown>;
  }>;
};

function fakeServer(existing: string[] = []) {
  const tools = new Map<string, Registered>();
  const updates = new Map<string, unknown>();
  const registeredTools = Object.fromEntries(
    existing.map((name) => [
      name,
      {
        _meta: undefined,
        update: (patch: unknown) => updates.set(name, patch),
      },
    ]),
  );
  const server = {
    registerTool: (
      name: string,
      config: Registered["config"],
      handler: Registered["handler"],
    ) => tools.set(name, { config, handler }),
    registerResource: vi.fn(),
    _registeredTools: registeredTools,
  };
  return { server, tools, updates };
}

const session = (scopes: string[]) => ({ userId: "user", scopes });
const NEW_TOOLS = [
  "open_raven",
  "viewer_today",
  "viewer_inbox",
  "viewer_files",
  "viewer_file_chunk",
  "viewer_file_share",
  "viewer_messages",
  "viewer_projects",
];

describe("registerViewer", () => {
  beforeEach(() => {
    Object.assign(env, {
      NEXT_PUBLIC_MAIL_APP_ENABLED: true,
      MCP_MAILBOX_TOOLS_ENABLED: true,
    });
  });

  it("registers open_raven and the tools only the viewer needs", () => {
    const { server, tools } = fakeServer();
    registerViewer(server as never, session(["mcp:read"]), createTestLogger());
    for (const name of NEW_TOOLS) expect(tools.has(name), name).toBe(true);
  });

  it("shows the viewer for open_raven in the nested form, for a model to choose", () => {
    const { server, tools } = fakeServer();
    registerViewer(server as never, session(["mcp:read"]), createTestLogger());
    const open = tools.get("open_raven");
    expect(open?.config._meta?.ui?.resourceUri).toBe(
      "ui://raven/viewer-test.html",
    );
    expect(open?.config._meta?.ui?.visibility).toBeUndefined();
    expect(open?.config.description?.length).toBeGreaterThan(40);
  });

  it("keeps the tools only the viewer needs away from the model", () => {
    const { server, tools } = fakeServer();
    registerViewer(server as never, session(["mcp:read"]), createTestLogger());
    for (const name of NEW_TOOLS.filter((tool) => tool !== "open_raven"))
      expect(tools.get(name)?.config._meta?.ui?.visibility, name).toEqual([
        "app",
      ]);
  });

  it("gives every new tool a title and the three hints", () => {
    const { server, tools } = fakeServer();
    registerViewer(server as never, session(["mcp:read"]), createTestLogger());
    for (const name of NEW_TOOLS) {
      const config = tools.get(name)?.config;
      expect(config?.title, name).toBeTruthy();
      expect(typeof config?.annotations?.title, name).toBe("string");
      for (const hint of ["readOnlyHint", "destructiveHint", "openWorldHint"])
        expect(typeof config?.annotations?.[hint], `${name}.${hint}`).toBe(
          "boolean",
        );
    }
  });

  it("registers nothing when the viewer is not installed", async () => {
    vi.resetModules();
    vi.doMock("@/utils/mcp/mail-client-bundle", () => ({
      getMailClientResourceUri: () => null,
      mailClientSupportsTwoCallSend: () => false,
      readMailClientHtml: vi.fn(),
    }));
    const { registerViewer: register } = await import("./viewer");
    const { server, tools, updates } = fakeServer(["list_threads"]);
    register(server as never, session(["mcp:read"]), createTestLogger());
    expect(tools.size).toBe(0);
    expect(updates.size).toBe(0);
    vi.doUnmock("@/utils/mcp/mail-client-bundle");
  });

  it("lets the list and search tools carry the view and keep their text answer", () => {
    const { server, updates } = fakeServer([
      ...VIEWER_LIST_TOOLS,
      "send_email",
    ]);
    registerViewer(server as never, session(["mcp:read"]), createTestLogger());
    for (const name of VIEWER_LIST_TOOLS)
      expect(updates.get(name), name).toMatchObject({
        _meta: { ui: { resourceUri: "ui://raven/viewer-test.html" } },
      });
    expect(updates.has("send_email")).toBe(false);
  });

  it("does not mark a tool that is registered for the app only", () => {
    const { server, updates } = fakeServer(["list_threads"]);
    (
      server._registeredTools as Record<string, { _meta?: unknown }>
    ).list_threads._meta = {
      ui: { visibility: ["app"] },
    };
    registerViewer(server as never, session(["mcp:read"]), createTestLogger());
    expect(updates.get("list_threads")).toMatchObject({
      _meta: {
        ui: { visibility: ["app"], resourceUri: "ui://raven/viewer-test.html" },
      },
    });
  });

  it("refuses a tool without the right the same tool needs today", async () => {
    const { server, tools } = fakeServer();
    registerViewer(server as never, session(["mcp:read"]), createTestLogger());
    await expect(
      tools.get("viewer_file_share")?.handler({
        emailAccountId: "a",
        itemId: "f",
      }),
    ).rejects.toThrow(/permission/i);
    const noRead = fakeServer();
    registerViewer(noRead.server as never, session([]), createTestLogger());
    await expect(noRead.tools.get("open_raven")?.handler({})).rejects.toThrow(
      /permission/i,
    );
  });

  it("gives open_raven a complete text answer and the place for the viewer", async () => {
    const { server, tools } = fakeServer();
    registerViewer(server as never, session(["mcp:read"]), createTestLogger());
    const result = await tools.get("open_raven")?.handler({
      place: "projects",
      query: "harbor",
    });
    expect(result?.structuredContent).toMatchObject({
      place: "projects",
      query: "harbor",
    });
    expect(result?.content[0].text.length).toBeGreaterThan(10);
  });
});

describe("the resource on each host", () => {
  function serverWithResource() {
    const fake = fakeServer();
    type Read = () => Promise<{
      contents: { uri: string; _meta: { ui: Record<string, unknown> } }[];
    }>;
    const resource: {
      readCallback: Read;
      update: (patch: { callback: Read }) => void;
    } = {
      readCallback: async () => ({
        contents: [
          {
            uri: "ui://raven/viewer-test.html",
            _meta: {
              ui: {
                prefersBorder: false,
                csp: { connectDomains: [], resourceDomains: [] },
              },
            },
          },
        ],
      }),
      update(patch) {
        resource.readCallback = patch.callback;
      },
    };
    Object.assign(fake.server, {
      _registeredResources: { "ui://raven/viewer-test.html": resource },
    });
    return { ...fake, resource };
  }
  const asHost = (agent: string) =>
    new Request("https://raven.test/mcp", { headers: { "user-agent": agent } });

  it("names the Claude domain for Claude only and keeps the empty address lists", async () => {
    const claude = serverWithResource();
    registerViewer(
      claude.server as never,
      session(["mcp:read"]),
      createTestLogger(),
      asHost("Claude-User"),
    );
    const ui = (await claude.resource.readCallback()).contents[0]._meta
      .ui as Record<string, unknown>;
    expect(ui.domain).toBe(
      claudeViewerDomain(`${env.NEXT_PUBLIC_BASE_URL.replace(/\/$/, "")}/mcp`),
    );
    expect(ui.csp).toEqual({ connectDomains: [], resourceDomains: [] });

    for (const agent of ["openai-mcp/1.0.0", "curl/8"]) {
      const other = serverWithResource();
      registerViewer(
        other.server as never,
        session(["mcp:read"]),
        createTestLogger(),
        asHost(agent),
      );
      const meta = (await other.resource.readCallback()).contents[0]._meta
        .ui as Record<string, unknown>;
      expect(meta.domain, agent).toBeUndefined();
      expect(meta.csp).toEqual({ connectDomains: [], resourceDomains: [] });
    }
  });
});

describe("the viewer on each host", () => {
  it("computes the Claude domain from the public address as the Claude documentation does", () => {
    expect(claudeViewerDomain("https://example.com/mcp")).toBe(
      "c3d80a4ed901ee05b21755a88273b4a4.claudemcpcontent.com",
    );
    const hash = createHash("sha256")
      .update("https://raven.test/mcp")
      .digest("hex")
      .slice(0, 32);
    expect(claudeViewerDomain("https://raven.test/mcp")).toBe(
      `${hash}.claudemcpcontent.com`,
    );
  });

  it("knows Claude and ChatGPT by what they send, and no other host", () => {
    const request = (headers: Record<string, string>) =>
      new Request("https://raven.test/mcp", { headers });
    expect(detectViewerHost(request({ "user-agent": "Claude-User" }))).toBe(
      "claude",
    );
    expect(
      detectViewerHost(request({ "user-agent": "openai-mcp/1.0.0" })),
    ).toBe("chatgpt");
    expect(detectViewerHost(request({ "user-agent": "curl/8" }))).toBe("other");
    expect(detectViewerHost(request({}))).toBe("other");
  });
});
