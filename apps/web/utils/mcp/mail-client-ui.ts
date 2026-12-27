import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { NO_SEND_PERMISSION_MESSAGE } from "@/utils/mcp/send-confirmation";
import { RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod";
import { editorSchema } from "@/utils/mcp/mail-client-contract";
import { resolveMcpEmailAccount } from "@/utils/mcp/account-selection";
import {
  browseMailForMcp,
  browseMailSchema,
  readMailForMcp,
  readMailSchema,
  saveMailDraftForMcp,
  sendMailForMcp,
  sendMailSchema,
  changeMailForMcp,
  changeMailSchema,
} from "@/utils/mcp/mail-client";
import { env } from "@/env";
import { isMcpSendAvailable } from "@/utils/mcp/config";
import type { Logger } from "@/utils/logger";
import { CONTENT_OF_OTHERS_NOTICE } from "@/utils/mcp/content-notice";
import { readableData } from "@/utils/ai/content-sanitizer";
import {
  getMailClientResourceUri,
  mailClientSupportsTwoCallSend,
  readMailClientHtml,
} from "@/utils/mcp/mail-client-bundle";
import { BRAND_NAME } from "@/utils/branding";
import { fitToLimit, MAX_ANSWER_CHARS } from "@/utils/mcp/viewer-size";

export function registerMailClient(
  server: McpServer,
  session: { userId: string; scopes: string[] },
  logger: Logger,
  options: { domain?: string } = {},
) {
  const resourceUri = getMailClientResourceUri();
  if (
    !resourceUri ||
    !env.NEXT_PUBLIC_MAIL_APP_ENABLED ||
    !env.MCP_MAILBOX_TOOLS_ENABLED
  )
    return;

  server.registerResource(
    "mail-client",
    resourceUri,
    { mimeType: RESOURCE_MIME_TYPE },
    async () => {
      assertScope(session.scopes, "mcp:read");
      return {
        contents: [
          {
            uri: resourceUri,
            mimeType: RESOURCE_MIME_TYPE,
            text: await readMailClientHtml(),
            _meta: {
              ui: {
                prefersBorder: false,
                csp: { connectDomains: [], resourceDomains: [] },
                ...(options.domain && { domain: options.domain }),
              },
            },
          },
        ],
      };
    },
  );
  server.registerTool(
    "open_mail",
    {
      title: `Open ${BRAND_NAME}`,
      description: `Open the mail client to browse, read, compose, and organize linked mailboxes. Link an ${BRAND_NAME} account first. Does not change mail.`,
      inputSchema: {
        emailAccountId: z
          .string()
          .optional()
          .describe(
            "Linked mailbox ID from list_email_accounts; defaults to the first linked mailbox.",
          ),
        threadId: z
          .string()
          .optional()
          .describe(
            "Thread ID in the selected mailbox to open; omit to browse the inbox.",
          ),
      },
      annotations: {
        title: `Open ${BRAND_NAME}`,
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: false,
      },
      _meta: {
        ui: { resourceUri },
        "openai/ui": { entrypoints: [{ type: "global" }, { type: "thread" }] },
      },
    },
    async (args) => {
      assertScope(session.scopes, "mcp:read");
      if (args.emailAccountId)
        await resolveMcpEmailAccount({
          userId: session.userId,
          emailAccountId: args.emailAccountId,
        });
      return result({ ...args, place: "emails" }, session.scopes);
    },
  );

  register({
    name: "browse_mail",
    title: "Browse mailbox",
    description: `List paginated mailbox threads and sidebar navigation. Browse a system view or a provider label/folder ID returned in navigation. Search uses the mailbox provider's syntax. Account ID comes from list_email_accounts. ${CONTENT_OF_OTHERS_NOTICE}`,
    schema: browseMailSchema,
    scope: "mcp:read",
    handler: browseMailForMcp,
    appOnly: true,
    destructiveHint: false,
    resource: false,
    othersContent: true,
  });
  register({
    name: "read_mail",
    title: "Read mail in client",
    description: `Read a complete thread for the mail interface, including mailbox draft references. Use browse_mail to obtain its thread ID. The html field is for display; the readable text is in the text part. ${CONTENT_OF_OTHERS_NOTICE}`,
    schema: readMailSchema,
    outputSchema: readMailOutputSchema,
    scope: "mcp:read",
    handler: readMailForMcp,
    appOnly: true,
    destructiveHint: false,
    resource: false,
    othersContent: true,
  });
  register({
    name: "save_mail_draft",
    title: "Save mail draft",
    description:
      "Create or update a mailbox draft for review; never sends. Body is plain text. Use replyToMessageId from read_thread to thread a reply. Use its returned draftId for subsequent edits. Requires account write permission.",
    schema: editorSchema,
    scope: "mcp:write",
    handler: saveMailDraftForMcp,
    appOnly: false,
    destructiveHint: false,
    resource: true,
  });
  if (isMcpSendAvailable() && mailClientSupportsTwoCallSend()) {
    register({
      name: "send_mail",
      title: "Send mail",
      description:
        "Send email using the connected application’s mcp:send capability. Two calls: the first sends nothing and returns a preview and a confirmationId; show the preview to the user, and only after they agree call again with the same content and that confirmationId. Body is plain text. Reuse mutationId and the exact payload on retries to avoid duplicate sends. An uncertain result must be reconciled in Sent before another send. Requires mcp:send permission.",
      schema: sendMailSchema,
      scope: "mcp:send",
      handler: sendMailForMcp,
      appOnly: true,
      destructiveHint: true,
      resource: false,
    });
  }
  register({
    name: "change_mail",
    title: "Organize mail",
    description:
      "Archive, undo archive, or set read state on a thread in the selected mailbox. Requires account write permission. Archive is recoverable using unarchive.",
    schema: changeMailSchema,
    scope: "mcp:write",
    handler: changeMailForMcp,
    appOnly: true,
    destructiveHint: false,
    resource: false,
  });

  function register<T extends z.ZodObject>({
    name,
    title,
    description,
    schema,
    outputSchema,
    scope,
    handler,
    appOnly,
    destructiveHint,
    resource,
    othersContent = false,
  }: {
    name: string;
    title: string;
    description: string;
    schema: T;
    outputSchema?: z.ZodObject;
    scope: string;
    handler: (
      userId: string,
      args: z.infer<T>,
      logger: Logger,
    ) => Promise<Record<string, unknown>>;
    appOnly: boolean;
    destructiveHint: boolean;
    resource: boolean;
    /** The answer holds text other people wrote. */
    othersContent?: boolean;
  }) {
    server.registerTool(
      name,
      {
        title,
        description,
        inputSchema: schema.shape,
        ...(outputSchema && { outputSchema: outputSchema.shape }),
        annotations: {
          title,
          readOnlyHint: scope === "mcp:read",
          destructiveHint,
          openWorldHint: true,
        },
        _meta: {
          ui: {
            visibility: appOnly ? ["app"] : ["app", "model"],
            ...(resource && { resourceUri }),
          },
        },
      },
      async (args) => {
        try {
          assertScope(session.scopes, scope);
          return result(
            await handler(session.userId, schema.parse(args), logger),
            session.scopes,
            othersContent,
          );
        } catch (error) {
          logger.warn("MCP tool failed", {
            tool: name,
            error: error instanceof Error ? error.message : error,
          });
          throw error;
        }
      },
    );
  }
}

const readMailOutputSchema = z.object({
  emailAccount: z.unknown(),
  threadId: z.string(),
  messages: z.array(
    z.looseObject({
      html: z
        .string()
        .nullable()
        .describe("For display; the readable text is in body."),
    }),
  ),
  permissions: z.unknown(),
});

function result(
  data: Record<string, unknown>,
  scopes: string[],
  othersContent = false,
) {
  // The screen reads the full payload; the text an AI reads has no html.
  const readableOf = (value: Record<string, unknown>) =>
    readableData(value, { dropKeys: ["html"], htmlKeys: ["description"] });
  // Data and text together stay under the limit; a cut is said in the answer.
  const { value, truncated } = fitToLimit(
    { ...data, permissions: getMailPermissions(scopes) },
    MAX_ANSWER_CHARS,
    (candidate) =>
      JSON.stringify(candidate).length +
      JSON.stringify(readableOf(candidate)).length,
  );
  const payload = truncated ? { ...value, truncated: true } : value;
  return {
    content: [
      { type: "text" as const, text: JSON.stringify(readableOf(payload)) },
      ...(othersContent
        ? [{ type: "text" as const, text: CONTENT_OF_OTHERS_NOTICE }]
        : []),
    ],
    structuredContent: payload,
  };
}

function assertScope(scopes: string[], required: string) {
  if (scopes.includes(required)) return;
  throw new Error(
    required === "mcp:send"
      ? NO_SEND_PERMISSION_MESSAGE
      : `Missing required permission: ${required}`,
  );
}

export function getMailPermissions(scopes: string[]) {
  return {
    read: scopes.includes("mcp:read"),
    write: scopes.includes("mcp:write"),
    send: isMcpSendAvailable() && scopes.includes("mcp:send"),
    settingsUrl: `${env.NEXT_PUBLIC_BASE_URL}/settings`,
  };
}
