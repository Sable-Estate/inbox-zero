import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { env } from "@/env";
import { readableData } from "@/utils/ai/content-sanitizer";
import { readableText } from "@/utils/ai/readable-text";
import { BRAND_NAME } from "@/utils/branding";
import type { Logger } from "@/utils/logger";
import { resolveMcpEmailAccount } from "@/utils/mcp/account-selection";
import { CONTENT_OF_OTHERS_NOTICE } from "@/utils/mcp/content-notice";
import { getMailClientResourceUri } from "@/utils/mcp/mail-client-bundle";
import {
  type ViewerPlace,
  viewerPlaceSchema,
} from "@/utils/mcp/mail-client-contract";
import {
  getMailPermissions,
  registerMailClient,
} from "@/utils/mcp/mail-client-ui";
import { NO_SEND_PERMISSION_MESSAGE } from "@/utils/mcp/send-confirmation";
import {
  appUrl,
  changeViewerConversation,
  loadViewerConversation,
  loadViewerFileChunk,
  loadViewerFiles,
  loadViewerInbox,
  loadViewerMessages,
  loadViewerProjects,
  loadViewerToday,
  shareViewerFile,
  viewerConversationActionInputShape,
  viewerConversationInputShape,
  viewerFileChunkInputShape,
  viewerFileShareInputShape,
  viewerFilesInputShape,
  viewerInboxInputShape,
  viewerListInputShape,
  viewerTodayInputShape,
} from "@/utils/mcp/viewer-data";
import {
  claudeViewerDomain,
  detectViewerHost,
  viewerServerAddress,
} from "@/utils/mcp/viewer-host";
import {
  answerSize,
  fitToLimit,
  MAX_ANSWER_CHARS,
} from "@/utils/mcp/viewer-size";

/**
 * The list and search tools people ask for by voice. They keep their text
 * answer; the view is added to them so an app with screens can show it too.
 */
export const VIEWER_LIST_TOOLS = [
  "list_threads",
  "search_inbox",
  "read_thread",
  "search_everything",
  "list_drive_files",
  "search_storage_files",
  "search_chats",
];

const PLACE_LABEL: Record<ViewerPlace, string> = {
  today: "Today",
  emails: "Emails",
  files: "Files",
  messages: "Messages",
  projects: "Projects",
};

type Session = { userId: string; scopes: string[] };

export function registerViewer(
  server: McpServer,
  session: Session,
  logger: Logger,
  request?: Request,
) {
  const resourceUri = getMailClientResourceUri();
  if (
    !resourceUri ||
    !env.NEXT_PUBLIC_MAIL_APP_ENABLED ||
    !env.MCP_MAILBOX_TOOLS_ENABLED
  )
    return;

  // Claude serves the viewer from a domain it derives from the server's
  // address, so the resource names it, for Claude only.
  const domain =
    request && detectViewerHost(request) === "claude"
      ? claudeViewerDomain(viewerServerAddress(request, logger))
      : undefined;
  registerMailClient(server, session, logger, { domain });

  const context = () => ({
    userId: session.userId,
    permissions: getMailPermissions(session.scopes),
    logger,
  });

  server.registerTool(
    "open_raven",
    {
      title: `Show ${BRAND_NAME}`,
      description: `Show the person their ${BRAND_NAME} on screen: Today (what needs an answer, next meetings, what is waiting), Emails, Files, Messages or Projects. Use it when the person wants to see, open or go through something, for example "show me my emails" or "open my files". Optionally pass the place, search words, and the id of an item (a thread ID from the search tools, a file ID, or a chat conversation ID) to open. Do not use it for a plain question: answer those in text with the search and read tools. Does not change anything. ${CONTENT_OF_OTHERS_NOTICE}`,
      inputSchema: {
        place: viewerPlaceSchema
          .optional()
          .describe(
            "Which place to show. Defaults to Today, or Emails when search words are given.",
          ),
        query: z
          .string()
          .trim()
          .max(500)
          .optional()
          .describe("Search words to show results for."),
        itemId: z
          .string()
          .max(256)
          .optional()
          .describe("A thread, file, project or chat conversation ID to open."),
        emailAccountId: z
          .string()
          .optional()
          .describe("Linked mailbox ID the item belongs to."),
      },
      annotations: {
        title: `Show ${BRAND_NAME}`,
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: false,
      },
      _meta: { ui: { resourceUri } },
    },
    async (args) => {
      assertScope(session.scopes, "mcp:read");
      if (args.emailAccountId)
        await resolveMcpEmailAccount({
          userId: session.userId,
          emailAccountId: args.emailAccountId,
        });
      const place: ViewerPlace =
        args.place ?? (args.query ? "emails" : "today");
      const permissions = getMailPermissions(session.scopes);
      const launch = {
        place,
        query: args.query ?? null,
        itemId: args.itemId ?? null,
        emailAccountId: args.emailAccountId ?? null,
        permissions,
        appUrl: appUrl(),
      };
      const summary = await summarize(place, args.query, context()).catch(
        () => null,
      );
      const text = [
        `${PLACE_LABEL[place]} is shown to the person${args.query ? ` for "${readableText(args.query)}"` : ""}.`,
        summary,
      ]
        .filter(Boolean)
        .join("\n");
      return {
        content: [{ type: "text" as const, text }],
        structuredContent: launch,
      };
    },
  );

  const appTool = ({
    name,
    title,
    description,
    shape,
    scope,
    readOnly,
    openWorld,
    othersContent,
    run,
  }: {
    name: string;
    title: string;
    description: string;
    shape: z.ZodRawShape;
    scope: "mcp:read" | "mcp:write";
    readOnly: boolean;
    openWorld: boolean;
    /** The answer holds text other people wrote. */
    othersContent: boolean;
    run: (args: unknown) => Promise<Record<string, unknown>>;
  }) =>
    server.registerTool(
      name,
      {
        title,
        description,
        inputSchema: shape,
        annotations: {
          title,
          readOnlyHint: readOnly,
          destructiveHint: false,
          openWorldHint: openWorld,
        },
        _meta: { ui: { visibility: ["app"] } },
      },
      async (args) => {
        assertScope(session.scopes, scope);
        try {
          return viewerResult(
            await run(z.object(shape).parse(args)),
            othersContent,
          );
        } catch (error) {
          logger.warn("Viewer tool failed", {
            tool: name,
            error: error instanceof Error ? error.message : error,
          });
          throw error;
        }
      },
    );

  appTool({
    name: "viewer_today",
    title: "Today for the viewer",
    description: `What needs an answer, the next meetings and what is waiting on others, across all linked mailboxes. For the ${BRAND_NAME} viewer. ${CONTENT_OF_OTHERS_NOTICE}`,
    shape: viewerTodayInputShape,
    scope: "mcp:read",
    readOnly: true,
    openWorld: true,
    othersContent: true,
    run: (args) =>
      loadViewerToday(z.object(viewerTodayInputShape).parse(args), context()),
  });
  appTool({
    name: "viewer_inbox",
    title: "Inbox for the viewer",
    description: `One list of the inbox threads of all linked mailboxes, newest first, with the mailbox of each; pass pageTokens from the last answer for more. For the ${BRAND_NAME} viewer. ${CONTENT_OF_OTHERS_NOTICE}`,
    shape: viewerInboxInputShape,
    scope: "mcp:read",
    readOnly: true,
    openWorld: true,
    othersContent: true,
    run: (args) =>
      loadViewerInbox(z.object(viewerInboxInputShape).parse(args), context()),
  });
  appTool({
    name: "viewer_files",
    title: "Files for the viewer",
    description: `Raven Drive, team spaces and linked drives in one list; open a folder or space with spaceId and folderId, or search by name. For the ${BRAND_NAME} viewer. ${CONTENT_OF_OTHERS_NOTICE}`,
    shape: viewerFilesInputShape,
    scope: "mcp:read",
    readOnly: true,
    openWorld: true,
    othersContent: true,
    run: (args) =>
      loadViewerFiles(z.object(viewerFilesInputShape).parse(args), context()),
  });
  appTool({
    name: "viewer_file_chunk",
    title: "File contents for the viewer",
    description: `One piece (up to 70,000 bytes, base64) of a Raven Drive file under 3 MB, for showing a picture, PDF or text in the ${BRAND_NAME} viewer; ask again with the next offset until done. ${CONTENT_OF_OTHERS_NOTICE}`,
    shape: viewerFileChunkInputShape,
    scope: "mcp:read",
    readOnly: true,
    openWorld: true,
    othersContent: true,
    run: (args) =>
      loadViewerFileChunk(
        z.object(viewerFileChunkInputShape).parse(args),
        context(),
      ),
  });
  appTool({
    name: "viewer_file_share",
    title: "Share link for the viewer",
    description: `Makes a share link for a Raven Drive file with the default end date, and can be called again for the same file. For the ${BRAND_NAME} viewer. Requires write permission.`,
    shape: viewerFileShareInputShape,
    scope: "mcp:write",
    readOnly: false,
    openWorld: true,
    othersContent: false,
    run: (args) =>
      shareViewerFile(
        z.object(viewerFileShareInputShape).parse(args),
        context(),
      ),
  });
  appTool({
    name: "viewer_messages",
    title: "Messages for the viewer",
    description: `Synced Slack and Teams chat conversations, newest first, one row per conversation with its unread mark, optionally matching search words. For the ${BRAND_NAME} viewer. ${CONTENT_OF_OTHERS_NOTICE}`,
    shape: viewerListInputShape,
    scope: "mcp:read",
    readOnly: true,
    openWorld: true,
    othersContent: true,
    run: (args) =>
      loadViewerMessages(z.object(viewerListInputShape).parse(args), context()),
  });
  appTool({
    name: "viewer_conversation",
    title: "Chat conversation for the viewer",
    description: `One page of a synced Slack or Teams chat conversation, oldest of the page first, with sender, time and text parts; pass the older cursor for the page before it. Reading changes nothing. For the ${BRAND_NAME} viewer. ${CONTENT_OF_OTHERS_NOTICE}`,
    shape: viewerConversationInputShape,
    scope: "mcp:read",
    readOnly: true,
    openWorld: true,
    othersContent: true,
    run: (args) =>
      loadViewerConversation(
        z.object(viewerConversationInputShape).parse(args),
        context(),
      ),
  });
  appTool({
    name: "viewer_conversation_action",
    title: "Change a chat conversation for the viewer",
    description: `Marks one synced chat conversation read or unread, done or restored, and answers its unread and done state after the change. For the ${BRAND_NAME} viewer. Requires write permission. ${CONTENT_OF_OTHERS_NOTICE}`,
    shape: viewerConversationActionInputShape,
    scope: "mcp:write",
    readOnly: false,
    openWorld: true,
    othersContent: true,
    run: (args) =>
      changeViewerConversation(
        z.object(viewerConversationActionInputShape).parse(args),
        context(),
      ),
  });
  appTool({
    name: "viewer_projects",
    title: "Projects for the viewer",
    description: `The person's projects with their item counts. For the ${BRAND_NAME} viewer.`,
    shape: viewerListInputShape,
    scope: "mcp:read",
    readOnly: true,
    openWorld: false,
    othersContent: false,
    run: (args) =>
      loadViewerProjects(z.object(viewerListInputShape).parse(args), context()),
  });

  showListToolsInViewer(server, resourceUri);
}

function showListToolsInViewer(server: McpServer, resourceUri: string) {
  const tools = (
    server as unknown as {
      _registeredTools?: Record<
        string,
        {
          _meta?: Record<string, unknown>;
          update: (patch: { _meta: Record<string, unknown> }) => void;
        }
      >;
    }
  )._registeredTools;
  for (const name of VIEWER_LIST_TOOLS) {
    const tool = tools?.[name];
    if (!tool) continue;
    const ui = (tool._meta?.ui ?? {}) as Record<string, unknown>;
    tool.update({ _meta: { ...tool._meta, ui: { ...ui, resourceUri } } });
  }
}

async function summarize(
  place: ViewerPlace,
  query: string | undefined,
  context: Parameters<typeof loadViewerToday>[1],
) {
  const lines: string[] = [];
  if (place === "today") {
    const page = await loadViewerToday({ limit: 5 }, context);
    const add = (title: string, rows: typeof page.answer) =>
      rows.length &&
      lines.push(
        `${title}:`,
        ...rows.map(
          (row) => `- ${[row.title, row.subject].filter(Boolean).join(": ")}`,
        ),
      );
    add("Needs an answer", page.answer);
    add("Coming up", page.meetings);
    add("Waiting on others", page.waiting);
  } else if (place === "emails") {
    const page = await loadViewerInbox({ query, limit: 8 }, context);
    lines.push(
      ...page.threads.map(
        (thread) =>
          `- ${thread.unread ? "(unread) " : ""}${thread.from}: ${thread.subject} [${thread.mailbox}]`,
      ),
    );
  } else if (place === "files") {
    const page = await loadViewerFiles({ query, limit: 10 }, context);
    lines.push(
      ...page.entries
        .slice(0, 10)
        .map((entry) => `- ${entry.name} (${entry.sourceLabel})`),
    );
  } else if (place === "messages") {
    const page = await loadViewerMessages({ query, limit: 8 }, context);
    if (page.status === "chatsOff") lines.push("Chats are switched off.");
    else if (page.status === "noChatLinked") lines.push("No chat is linked.");
    else
      lines.push(
        ...page.rows.map(
          (row) =>
            `- ${row.unread ? "(unread) " : ""}${row.title}: ${row.detail.slice(0, 120)}`,
        ),
      );
  } else {
    const page = await loadViewerProjects({ query, limit: 10 }, context);
    lines.push(...page.rows.map((row) => `- ${row.title}`));
  }
  if (!lines.length) return null;
  return [...lines, CONTENT_OF_OTHERS_NOTICE].join("\n");
}

function viewerResult(data: Record<string, unknown>, othersContent: boolean) {
  // The viewer reads the full answer; the text an AI reads has no html and no file bytes.
  const readableOf = (value: Record<string, unknown>) =>
    readableData(value, {
      dropKeys: ["html", "dataBase64"],
      htmlKeys: ["description"],
    });
  const { value, truncated } = fitToLimit(data, MAX_ANSWER_CHARS, answerSize);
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
