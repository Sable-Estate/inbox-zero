import { z } from "zod";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createEmailProvider } from "@/utils/email/provider";
import { resolveMcpEmailAccount } from "@/utils/mcp/account-selection";
import { createTestLogger, getMockMessage } from "@/__tests__/helpers";
import { env } from "@/env";
import { registerMailClient } from "./mail-client-ui";

vi.mock("server-only", () => ({}));
vi.mock("@/utils/email/provider");
vi.mock("@/utils/redis/email-provider-rate-limit", async (importActual) => ({
  ...(await importActual<
    typeof import("@/utils/redis/email-provider-rate-limit")
  >()),
  isEmailProviderRateLimitRedisConfigured: () => false,
  getEmailProviderRateLimitStateFromRedis: async () => null,
}));
vi.mock("@/utils/mcp/account-selection");
vi.mock("@/utils/mcp/mail-client-bundle", () => ({
  getMailClientResourceUri: () => "ui://mail",
  mailClientSupportsTwoCallSend: () => false,
  readMailClientHtml: vi.fn(),
}));
vi.mock("@/env", async (importActual) => {
  const actual = await importActual<typeof import("@/env")>();
  return { env: { ...actual.env } };
});

const html = '<p>Visible</p><div style="display:none">SECRETWORDS</div>';

describe("mail screen tool results", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    Object.assign(env, {
      NEXT_PUBLIC_MAIL_APP_ENABLED: true,
      MCP_MAILBOX_TOOLS_ENABLED: true,
    });
    vi.mocked(resolveMcpEmailAccount).mockResolvedValue({
      id: "account",
      email: "owner@example.com",
      name: null,
      provider: "google",
    });
  });

  it("gives the screen the html and the AI text without it", async () => {
    vi.mocked(createEmailProvider).mockResolvedValue({
      getThread: vi.fn().mockResolvedValue({
        messages: [getMockMessage({ id: "m", threadId: "t", textHtml: html })],
      }),
    } as never);
    const tools = new Map<string, (args: unknown) => Promise<unknown>>();
    registerMailClient(
      {
        registerResource: vi.fn(),
        registerTool: (name: string, _config: unknown, handler: never) =>
          tools.set(name, handler),
      } as never,
      { userId: "user", scopes: ["mcp:read"] },
      createTestLogger(),
    );

    const result = (await tools.get("read_mail")?.({
      emailAccountId: "account",
      threadId: "t",
    })) as {
      content: { text: string }[];
      structuredContent: { messages: { html: string }[] };
    };

    expect(result.structuredContent.messages[0].html).toBe(html);
    expect(result.content[0].text).not.toContain("SECRETWORDS");
    expect(result.content[0].text).not.toContain("<p>");
    expect(result.content[0].text).toContain("Visible");
  });

  it("keeps the output schema open to every field the answer carries", async () => {
    vi.mocked(createEmailProvider).mockResolvedValue({
      getThread: vi.fn().mockResolvedValue({
        messages: [getMockMessage({ id: "m", threadId: "t", textHtml: html })],
      }),
    } as never);
    const tools = new Map<
      string,
      { config: { outputSchema?: Record<string, never> }; handler: never }
    >();
    registerMailClient(
      {
        registerResource: vi.fn(),
        registerTool: (name: string, config: never, handler: never) =>
          tools.set(name, { config, handler }),
      } as never,
      { userId: "user", scopes: ["mcp:read"] },
      createTestLogger(),
    );
    const read = tools.get("read_mail");
    const result = (await (
      read?.handler as unknown as (args: unknown) => Promise<unknown>
    )({ emailAccountId: "account", threadId: "t" })) as {
      structuredContent: unknown;
    };

    expect(() =>
      z.object(read?.config.outputSchema ?? {}).parse(result.structuredContent),
    ).not.toThrow();
  });

  it("says that the html is for display and the readable text is in the text part", () => {
    const configs = new Map<string, Record<string, unknown>>();
    registerMailClient(
      {
        registerResource: vi.fn(),
        registerTool: (name: string, config: Record<string, unknown>) =>
          configs.set(name, config),
      } as never,
      { userId: "user", scopes: ["mcp:read"] },
      createTestLogger(),
    );

    const config = configs.get("read_mail");
    expect(config?.description).toContain(
      "The html field is for display; the readable text is in the text part.",
    );
    const output = config?.outputSchema as {
      messages: { element: { shape: { html: { description?: string } } } };
    };
    expect(output.messages.element.shape.html.description).toBe(
      "For display; the readable text is in body.",
    );
  });
});

describe("mail screen as the viewer", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    Object.assign(env, {
      NEXT_PUBLIC_MAIL_APP_ENABLED: true,
      MCP_MAILBOX_TOOLS_ENABLED: true,
    });
    vi.mocked(resolveMcpEmailAccount).mockResolvedValue({
      id: "account",
      email: "owner@example.com",
      name: null,
      provider: "google",
    });
  });

  function register(host: "claude" | "chatgpt" | "other") {
    const tools = new Map<string, (args: unknown) => Promise<unknown>>();
    let readResource: () => Promise<{
      contents: { _meta: { ui: Record<string, unknown> } }[];
    }> = async () => {
      throw new Error("no resource");
    };
    registerMailClient(
      {
        registerResource: (
          _n: string,
          _u: string,
          _m: unknown,
          read: never,
        ) => {
          readResource = read;
        },
        registerTool: (name: string, _config: unknown, handler: never) =>
          tools.set(name, handler),
      } as never,
      { userId: "user", scopes: ["mcp:read"] },
      createTestLogger(),
      { host },
    );
    return { tools, readResource: () => readResource() };
  }

  it("names the Claude domain on the resource for Claude only, and allows no outside address", async () => {
    const claude = (await register("claude").readResource()).contents[0]._meta
      .ui;
    expect(String(claude.domain)).toMatch(
      /^[0-9a-f]{32}\.claudemcpcontent\.com$/,
    );
    expect(claude.csp).toEqual({ connectDomains: [], resourceDomains: [] });
    for (const host of ["chatgpt", "other"] as const) {
      const ui = (await register(host).readResource()).contents[0]._meta.ui;
      expect(ui.domain).toBeUndefined();
      expect(ui.csp).toEqual({ connectDomains: [], resourceDomains: [] });
    }
  });

  it("opens Emails for open_mail", async () => {
    const result = (await register("other").tools.get("open_mail")?.({})) as {
      structuredContent: { place: string };
    };
    expect(result.structuredContent.place).toBe("emails");
  });

  it("lists the attachments of a conversation for the viewer", async () => {
    vi.mocked(createEmailProvider).mockResolvedValue({
      getThread: vi.fn().mockResolvedValue({
        messages: [
          {
            ...getMockMessage({
              id: "m",
              threadId: "t",
              textHtml: "<p>Hi</p>",
            }),
            attachments: [
              {
                attachmentId: "a1",
                filename: "plan.pdf",
                mimeType: "application/pdf",
                size: 1200,
                headers: {},
              },
            ],
            inline: [],
          },
        ],
      }),
    } as never);
    const result = (await register("other").tools.get("read_mail")?.({
      emailAccountId: "account",
      threadId: "t",
    })) as { structuredContent: { messages: { attachments: unknown[] }[] } };
    expect(result.structuredContent.messages[0].attachments).toEqual([
      {
        attachmentId: "a1",
        filename: "plan.pdf",
        mimeType: "application/pdf",
        size: 1200,
        inline: false,
      },
    ]);
  });

  it("answers in under 100,000 characters for a very long mail", async () => {
    vi.mocked(createEmailProvider).mockResolvedValue({
      getThread: vi.fn().mockResolvedValue({
        messages: [
          getMockMessage({
            id: "m",
            threadId: "t",
            textHtml: `<p>${"word ".repeat(80_000)}</p>`,
          }),
        ],
      }),
    } as never);
    const result = (await register("other").tools.get("read_mail")?.({
      emailAccountId: "account",
      threadId: "t",
    })) as { content: { text: string }[]; structuredContent: unknown };
    expect(JSON.stringify(result.structuredContent).length).toBeLessThan(
      100_000,
    );
    expect(result.content[0].text.length).toBeLessThan(100_000);
  });
});
