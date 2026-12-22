import { assertCanUseDigestsIfNeeded } from "@/utils/premium/server";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import {
  LATEST_PROTOCOL_VERSION,
  SUPPORTED_PROTOCOL_VERSIONS,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { getStatsByPeriod } from "@/app/api/user/stats/by-period/controller";
import { getResponseTimeStats } from "@/utils/stats/response-time/controller";
import { toRuleWriteInput } from "@/app/api/v1/rules/request";
import { apiRuleSelect, serializeRule } from "@/app/api/v1/rules/serializers";
import { ruleRequestBodySchema } from "@/app/api/v1/rules/validation";
import { env } from "@/env";
import { BRAND_NAME } from "@/utils/branding";
import { createEmailProvider } from "@/utils/email/provider";
import { createScopedLogger } from "@/utils/logger";
import prisma from "@/utils/prisma";
import { createRule, deleteRule, updateRule } from "@/utils/rule/rule";
import {
  listMcpEmailAccounts,
  resolveMcpEmailAccount,
} from "@/utils/mcp/account-selection";
import type { MCP_SCOPES } from "@/utils/mcp/config";
import { isMcpServerEnabledForUser } from "@/utils/mcp/access";
import {
  registerMailClient,
  getMailPermissions,
} from "@/utils/mcp/mail-client-ui";
import {
  createDraftForMcp,
  createDraftInputShape,
  mcpAccountSelectorShape,
  readThreadForMcp,
  readThreadInputShape,
  searchInboxForMcp,
  searchInboxInputShape,
} from "@/utils/mcp/email-tools";
import { isMcpSendAvailable } from "@/utils/mcp/config";
import { sendDraftForMcp, sendDraftInputShape } from "@/utils/mcp/send-draft";
import {
  cancelScheduledSendForMcp,
  cancelScheduledSendInputShape,
  listScheduledSendsForMcp,
} from "@/utils/mcp/scheduled-sends";
import {
  attachToDraftForMcp,
  attachToDraftInputShape,
} from "@/utils/mcp/attach-draft";
import {
  saveToDriveForMcp,
  saveToDriveInputShape,
} from "@/utils/mcp/save-to-drive";
import {
  readAttachmentForMcp,
  readAttachmentInputShape,
} from "@/utils/mcp/read-attachment";
import {
  createDriveFolderForMcp,
  createDriveFolderInputShape,
  deleteDriveItemForMcp,
  deleteDriveItemInputShape,
  listDriveFilesForMcp,
  listDriveFilesInputShape,
  listDriveSpacesForMcp,
  listDriveSpacesInputShape,
  listRecycleBinForMcp,
  listRecycleBinInputShape,
  moveDriveItemForMcp,
  moveDriveItemInputShape,
  renameDriveItemForMcp,
  renameDriveItemInputShape,
  restoreDriveItemForMcp,
  restoreDriveItemInputShape,
} from "@/utils/mcp/drive-folders";
import {
  readDriveFileForMcp,
  readDriveFileInputShape,
} from "@/utils/mcp/drive-read";

const logger = createScopedLogger("mcp-server");
type ToolResultData = Record<string, unknown>;
const readOnlyAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  openWorldHint: false,
};
const ruleWriteAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  openWorldHint: true,
};
const destructiveAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  openWorldHint: false,
};
const mailboxReadAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  openWorldHint: true,
};
const mailboxWriteAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  openWorldHint: true,
};

export async function handleMcpServerRequest(
  request: Request,
  session: { userId: string; scopes: string[]; clientId?: string },
) {
  const userId = session.userId;
  if (!userId) {
    return new Response(null, { status: 401 });
  }

  if (!(await isMcpServerEnabledForUser(userId))) {
    return new Response(null, { status: 403 });
  }

  const toolLogger = logger.with({
    userId,
    ...(session.clientId ? { clientId: session.clientId } : {}),
  });

  const server = new McpServer(
    { name: `${BRAND_NAME} MCP`, version: "1.0.0" },
    {
      instructions: env.MCP_MAILBOX_TOOLS_ENABLED
        ? "Use list_email_accounts when targeting a specific inbox. Search and read tools return mail; create_draft saves a mailbox draft and never sends (with replyToMessageId, optionally replyAll, it makes a threaded reply that quotes the original with its images; with forwardMessageId and to it makes a forward carrying the original and its attachments); attach_to_draft adds a file (up to 18 MB, from an email, a link or base64) to a draft; save_to_drive saves any file (up to 100 MB) to the company drive and returns an expiring share link, which is how files over 18 MB are sent. When an email carries a file, by default also save the file with save_to_drive FIRST and put its share link in the email body (before create_draft), in addition to attaching it when it is under 18 MB, unless the user says not to; never pass large files as base64. To read what an attachment says, call read_thread for its messageId and attachmentId, then read_attachment (PDF, Word, Excel, PowerPoint, text, CSV, pictures and zip/tar archives). list_drive_files, read_drive_file (opens a file already in the drive), create_drive_folder, rename_drive_item, move_drive_item, delete_drive_item (recycle bin only, kept up to 180 days), list_recycle_bin and restore_drive_item manage only the signed-in person's own drive space. send_draft (requires send permission) sends an existing draft, with its attachments, after the recipient is confirmed; give sendAt to send later, then list_scheduled_sends and cancel_scheduled_send manage the waiting emails. Rule and stats tools accept emailAccountId or emailAddress and default to the first linked account."
        : "Use list_email_accounts when targeting a specific inbox. Rule and stats tools accept emailAccountId or emailAddress and default to the first linked account.",
    },
  );

  const runTool =
    (
      name: string,
      required: (typeof MCP_SCOPES)[number],
      handler: (args: Record<string, unknown>) => Promise<ToolResultData>,
    ) =>
    async (args: Record<string, unknown>) => {
      try {
        assertMcpScope(session.scopes, required);
        const data = await handler(args);
        toolLogger.info("MCP tool call", {
          tool: name,
          ...emailAccountLogFields(data),
        });
        return createToolResult(data);
      } catch (error) {
        toolLogger.warn("MCP tool failed", {
          tool: name,
          error: error instanceof Error ? error.message : error,
        });
        throw error;
      }
    };

  server.registerTool(
    "list_email_accounts",
    {
      title: "List email accounts",
      description: "List the inbox accounts linked to the authenticated user.",
      annotations: { ...readOnlyAnnotations, title: "List email accounts" },
    },
    runTool("list_email_accounts", "mcp:read", async () => ({
      accounts: await listMcpEmailAccounts(userId),
      permissions: getMailPermissions(session.scopes),
    })),
  );

  if (env.MCP_MAILBOX_TOOLS_ENABLED) {
    server.registerTool(
      "search_inbox",
      {
        title: "Search inbox",
        description:
          "Search one inbox and return message metadata and snippets. Does not return full message bodies, send email, or change mail.",
        inputSchema: searchInboxInputShape,
        annotations: { ...mailboxReadAnnotations, title: "Search inbox" },
      },
      runTool("search_inbox", "mcp:read", async (args) =>
        searchInboxForMcp({
          userId,
          query: String(args.query),
          maxResults:
            typeof args.maxResults === "number" ? args.maxResults : undefined,
          pageToken:
            typeof args.pageToken === "string" ? args.pageToken : undefined,
          emailAccountId:
            typeof args.emailAccountId === "string"
              ? args.emailAccountId
              : undefined,
          emailAddress:
            typeof args.emailAddress === "string"
              ? args.emailAddress
              : undefined,
          logger: toolLogger,
        }),
      ),
    );

    server.registerTool(
      "read_thread",
      {
        title: "Read thread",
        description:
          "Read messages from one inbox thread by thread ID. Returns plain-text bodies truncated per message.",
        inputSchema: readThreadInputShape,
        annotations: { ...mailboxReadAnnotations, title: "Read thread" },
      },
      runTool("read_thread", "mcp:read", async (args) =>
        readThreadForMcp({
          userId,
          threadId: String(args.threadId),
          maxMessages:
            typeof args.maxMessages === "number" ? args.maxMessages : undefined,
          emailAccountId:
            typeof args.emailAccountId === "string"
              ? args.emailAccountId
              : undefined,
          emailAddress:
            typeof args.emailAddress === "string"
              ? args.emailAddress
              : undefined,
          logger: toolLogger,
        }),
      ),
    );

    server.registerTool(
      "create_draft",
      {
        title: "Create draft",
        description:
          "Create a mailbox draft with a recipient, subject, and body. Also makes a reply (replyToMessageId), a reply all (replyAll), or a forward with the quoted original (forwardMessageId). Saves the draft for review without sending email.",
        inputSchema: createDraftInputShape,
        annotations: { ...mailboxWriteAnnotations, title: "Create draft" },
      },
      runTool("create_draft", "mcp:write", async (args) =>
        createDraftForMcp({
          userId,
          to: typeof args.to === "string" ? args.to : undefined,
          subject: typeof args.subject === "string" ? args.subject : undefined,
          body: String(args.body),
          ...optionalStrings(args, [
            "cc",
            "bcc",
            "replyToMessageId",
            "forwardMessageId",
          ]),
          replyAll: args.replyAll === true,
          emailAccountId:
            typeof args.emailAccountId === "string"
              ? args.emailAccountId
              : undefined,
          emailAddress:
            typeof args.emailAddress === "string"
              ? args.emailAddress
              : undefined,
          logger: toolLogger,
        }),
      ),
    );
  }

  if (isMcpSendAvailable()) {
    server.registerTool(
      "attach_to_draft",
      {
        title: "Attach file to draft",
        description:
          "Add one file (up to 18 MB, 18 MB total per draft) to an existing draft from create_draft. Source is an attachment on an existing email (fromMessageId + attachmentId from read_thread), a public https link that downloads the file, or base64 content with a filename (base64 only for small files under about 3 MB; larger files must come from an email attachment or a link). Files over 18 MB cannot be attached; use save_to_drive and put the link in the email instead.",
        inputSchema: attachToDraftInputShape,
        annotations: {
          ...mailboxWriteAnnotations,
          title: "Attach file to draft",
        },
      },
      runTool("attach_to_draft", "mcp:write", async (args) =>
        attachToDraftForMcp({
          userId,
          draftId: String(args.draftId),
          fromMessageId:
            typeof args.fromMessageId === "string"
              ? args.fromMessageId
              : undefined,
          attachmentId:
            typeof args.attachmentId === "string"
              ? args.attachmentId
              : undefined,
          url: typeof args.url === "string" ? args.url : undefined,
          contentBase64:
            typeof args.contentBase64 === "string"
              ? args.contentBase64
              : undefined,
          filename:
            typeof args.filename === "string" ? args.filename : undefined,
          mimeType:
            typeof args.mimeType === "string" ? args.mimeType : undefined,
          ...accountSelector(args),
          logger: toolLogger,
        }),
      ),
    );
  }

  if (isMcpSendAvailable()) {
    server.registerTool(
      "save_to_drive",
      {
        title: "Save file to drive",
        description:
          "Save one file (up to 100 MB) to the company drive and return an expiring share link. Source is an attachment on an email (fromMessageId + attachmentId from read_thread), a public https link, or base64 content with a filename. Use this for files over 18 MB, then put the link in the email body. The original file name is kept when the source is an email attachment or a link.",
        inputSchema: saveToDriveInputShape,
        annotations: {
          ...mailboxWriteAnnotations,
          title: "Save file to drive",
        },
      },
      runTool("save_to_drive", "mcp:write", async (args) =>
        saveToDriveForMcp({
          userId,
          fromMessageId:
            typeof args.fromMessageId === "string"
              ? args.fromMessageId
              : undefined,
          attachmentId:
            typeof args.attachmentId === "string"
              ? args.attachmentId
              : undefined,
          url: typeof args.url === "string" ? args.url : undefined,
          contentBase64:
            typeof args.contentBase64 === "string"
              ? args.contentBase64
              : undefined,
          filename:
            typeof args.filename === "string" ? args.filename : undefined,
          mimeType:
            typeof args.mimeType === "string" ? args.mimeType : undefined,
          folderId:
            typeof args.folderId === "string" ? args.folderId : undefined,
          createLink:
            typeof args.createLink === "boolean" ? args.createLink : undefined,
          expiresInDays:
            typeof args.expiresInDays === "number"
              ? args.expiresInDays
              : undefined,
          linkPassword:
            typeof args.linkPassword === "string"
              ? args.linkPassword
              : undefined,
          ...accountSelector(args),
          logger: toolLogger,
        }),
      ),
    );
  }

  if (env.MCP_MAILBOX_TOOLS_ENABLED) {
    server.registerTool(
      "read_attachment",
      {
        title: "Read attachment",
        description:
          "Open an email attachment and read it: PDF, Word (.docx), Excel (.xlsx, returned sheet by sheet), PowerPoint (.pptx), CSV/text/JSON/HTML files, and pictures (PNG, JPEG, GIF, WebP up to 4 MB, returned as an image). Get messageId and attachmentId from read_thread. Archives (zip, tar, tar.gz, gz) are listed with a preview of the readable files inside; pass entryPath to open one file in full. 7z, rar and old .xls/.doc/.ppt cannot be opened; use save_to_drive for a link instead.",
        inputSchema: readAttachmentInputShape,
        annotations: { ...mailboxReadAnnotations, title: "Read attachment" },
      },
      runTool("read_attachment", "mcp:read", async (args) =>
        readAttachmentForMcp({
          userId,
          messageId: String(args.messageId),
          attachmentId: String(args.attachmentId),
          entryPath:
            typeof args.entryPath === "string" ? args.entryPath : undefined,
          maxChars:
            typeof args.maxChars === "number" ? args.maxChars : undefined,
          ...accountSelector(args),
          logger: toolLogger,
        }),
      ),
    );
  }

  if (isMcpSendAvailable()) {
    const str = (v: unknown) => (typeof v === "string" ? v : undefined);
    server.registerTool(
      "list_drive_spaces",
      {
        title: "List drive spaces",
        description:
          "List the drive spaces the signed-in person can use: their own drive space and, only where team spaces are turned on for their mailbox, the team spaces and enterprise space the drive lists for them, with each space's ID, name and size. Pass a space ID as spaceId to the other drive tools. It never lists another person's own space.",
        inputSchema: listDriveSpacesInputShape,
        annotations: { ...mailboxReadAnnotations, title: "List drive spaces" },
      },
      runTool("list_drive_spaces", "mcp:read", async (args) =>
        listDriveSpacesForMcp({
          userId,
          ...accountSelector(args),
          logger: toolLogger,
        }),
      ),
    );
    server.registerTool(
      "list_drive_files",
      {
        title: "List drive files",
        description:
          "List files and folders in the signed-in person's own drive space, or in one of their team spaces when spaceId is given (spaces from list_drive_spaces; never another person's own space). Defaults to the top folder; pass folderId to open a folder.",
        inputSchema: listDriveFilesInputShape,
        annotations: { ...mailboxReadAnnotations, title: "List drive files" },
      },
      runTool("list_drive_files", "mcp:read", async (args) =>
        listDriveFilesForMcp({
          userId,
          spaceId: str(args.spaceId),
          folderId: str(args.folderId),
          marker: str(args.marker),
          limit: typeof args.limit === "number" ? args.limit : undefined,
          ...accountSelector(args),
          logger: toolLogger,
        }),
      ),
    );
    server.registerTool(
      "create_drive_folder",
      {
        title: "Create drive folder",
        description:
          "Create a folder in the signed-in person's own drive space, or in one of their team spaces when spaceId is given (from list_drive_spaces).",
        inputSchema: createDriveFolderInputShape,
        annotations: {
          ...mailboxWriteAnnotations,
          title: "Create drive folder",
        },
      },
      runTool("create_drive_folder", "mcp:write", async (args) =>
        createDriveFolderForMcp({
          userId,
          spaceId: str(args.spaceId),
          name: String(args.name),
          parentFolderId: str(args.parentFolderId),
          ...accountSelector(args),
          logger: toolLogger,
        }),
      ),
    );
    server.registerTool(
      "rename_drive_item",
      {
        title: "Rename drive item",
        description:
          "Rename a file or folder in the signed-in person's own drive space, or in one of their team spaces when spaceId is given (from list_drive_spaces).",
        inputSchema: renameDriveItemInputShape,
        annotations: { ...mailboxWriteAnnotations, title: "Rename drive item" },
      },
      runTool("rename_drive_item", "mcp:write", async (args) =>
        renameDriveItemForMcp({
          userId,
          spaceId: str(args.spaceId),
          itemId: String(args.itemId),
          newName: String(args.newName),
          ...accountSelector(args),
          logger: toolLogger,
        }),
      ),
    );
    server.registerTool(
      "move_drive_item",
      {
        title: "Move drive item",
        description:
          "Move a file or folder to another folder. Works inside the signed-in person's own drive space, inside one of their team spaces (spaceId), or between those spaces (toSpaceId), using space IDs from list_drive_spaces. To put a new file in a team space, save it with save_to_drive first, then move it here.",
        inputSchema: moveDriveItemInputShape,
        annotations: { ...mailboxWriteAnnotations, title: "Move drive item" },
      },
      runTool("move_drive_item", "mcp:write", async (args) =>
        moveDriveItemForMcp({
          userId,
          spaceId: str(args.spaceId),
          toSpaceId: str(args.toSpaceId),
          itemId: String(args.itemId),
          toFolderId: String(args.toFolderId),
          ...accountSelector(args),
          logger: toolLogger,
        }),
      ),
    );
    server.registerTool(
      "delete_drive_item",
      {
        title: "Delete drive item",
        description:
          "Move a file or folder in the signed-in person's own drive space, or in one of their team spaces when spaceId is given, to that space's recycle bin. It stays there for up to 180 days and can be restored with restore_drive_item; it is not erased permanently. Confirm with the person before deleting.",
        inputSchema: deleteDriveItemInputShape,
        annotations: {
          readOnlyHint: false,
          destructiveHint: true,
          openWorldHint: true,
          title: "Delete drive item",
        },
      },
      runTool("delete_drive_item", "mcp:write", async (args) =>
        deleteDriveItemForMcp({
          userId,
          spaceId: str(args.spaceId),
          itemId: String(args.itemId),
          ...accountSelector(args),
          logger: toolLogger,
        }),
      ),
    );
    server.registerTool(
      "read_drive_file",
      {
        title: "Read drive file",
        description:
          "Open a file already saved in the signed-in person's own drive space, or in one of their team spaces when spaceId is given (from list_drive_spaces), and read it: PDF, Word, Excel, PowerPoint, CSV/text files, pictures (up to 4 MB) and zip/tar archives (pass entryPath to open one file inside). Get itemId from list_drive_files. Files over 100 MB cannot be opened.",
        inputSchema: readDriveFileInputShape,
        annotations: { ...mailboxReadAnnotations, title: "Read drive file" },
      },
      runTool("read_drive_file", "mcp:read", async (args) =>
        readDriveFileForMcp({
          userId,
          spaceId: str(args.spaceId),
          itemId: String(args.itemId),
          entryPath: str(args.entryPath),
          maxChars:
            typeof args.maxChars === "number" ? args.maxChars : undefined,
          ...accountSelector(args),
          logger: toolLogger,
        }),
      ),
    );
    server.registerTool(
      "list_recycle_bin",
      {
        title: "List recycle bin",
        description:
          "List files and folders deleted from the signed-in person's own drive space, or from one of their team spaces when spaceId is given, that are still in the recycle bin (kept up to 180 days).",
        inputSchema: listRecycleBinInputShape,
        annotations: { ...mailboxReadAnnotations, title: "List recycle bin" },
      },
      runTool("list_recycle_bin", "mcp:read", async (args) =>
        listRecycleBinForMcp({
          userId,
          spaceId: str(args.spaceId),
          marker: str(args.marker),
          limit: typeof args.limit === "number" ? args.limit : undefined,
          ...accountSelector(args),
          logger: toolLogger,
        }),
      ),
    );
    server.registerTool(
      "restore_drive_item",
      {
        title: "Restore drive item",
        description:
          "Restore a file or folder from a recycle bin back into the space it was deleted from: the signed-in person's own drive space, or one of their team spaces when spaceId is given. Get itemId from list_recycle_bin with the same spaceId.",
        inputSchema: restoreDriveItemInputShape,
        annotations: {
          ...mailboxWriteAnnotations,
          title: "Restore drive item",
        },
      },
      runTool("restore_drive_item", "mcp:write", async (args) =>
        restoreDriveItemForMcp({
          userId,
          spaceId: str(args.spaceId),
          itemId: String(args.itemId),
          ...accountSelector(args),
          logger: toolLogger,
        }),
      ),
    );
  }

  if (isMcpSendAvailable()) {
    server.registerTool(
      "send_draft",
      {
        title: "Send draft",
        description:
          "Send an existing mailbox draft (from create_draft), now or later with sendAt (delayed send). Requires the send permission and confirmRecipients listing every recipient of the draft. This sends real email.",
        inputSchema: sendDraftInputShape,
        annotations: {
          readOnlyHint: false,
          destructiveHint: true,
          openWorldHint: true,
          title: "Send draft",
        },
      },
      runTool("send_draft", "mcp:send", async (args) =>
        sendDraftForMcp({
          userId,
          draftId: String(args.draftId),
          confirmRecipients: String(args.confirmRecipients),
          mutationId:
            typeof args.mutationId === "string" ? args.mutationId : undefined,
          queuedAt:
            typeof args.queuedAt === "number" ? args.queuedAt : undefined,
          sendAt: typeof args.sendAt === "string" ? args.sendAt : undefined,
          ...accountSelector(args),
          logger: toolLogger,
        }),
      ),
    );

    server.registerTool(
      "list_scheduled_sends",
      {
        title: "List scheduled sends",
        description:
          "List emails waiting to be sent later (set with send_draft sendAt): id, recipient, subject and send time.",
        inputSchema: mcpAccountSelectorShape,
        annotations: { ...readOnlyAnnotations, title: "List scheduled sends" },
      },
      runTool("list_scheduled_sends", "mcp:send", async (args) =>
        listScheduledSendsForMcp({ userId, ...accountSelector(args) }),
      ),
    );

    server.registerTool(
      "cancel_scheduled_send",
      {
        title: "Cancel scheduled send",
        description:
          "Cancel a scheduled email by the id from list_scheduled_sends before it is sent. The draft stays in the mailbox.",
        inputSchema: cancelScheduledSendInputShape,
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          title: "Cancel scheduled send",
        },
      },
      runTool("cancel_scheduled_send", "mcp:send", async (args) =>
        cancelScheduledSendForMcp({
          userId,
          scheduledEmailId: String(args.scheduledEmailId),
          ...accountSelector(args),
        }),
      ),
    );
  }

  server.registerTool(
    "list_rules",
    {
      title: "List rules",
      description: "List automation rules for one inbox account.",
      inputSchema: mcpAccountSelectorShape,
      annotations: { ...readOnlyAnnotations, title: "List rules" },
    },
    runTool("list_rules", "mcp:read", async (args) => {
      const emailAccount = await resolveMcpEmailAccount({
        userId,
        ...accountSelector(args),
      });
      const rules = await prisma.rule.findMany({
        where: { emailAccountId: emailAccount.id },
        select: apiRuleSelect,
        orderBy: { createdAt: "asc" },
      });

      return {
        emailAccount,
        rules: rules.map(serializeRule),
      };
    }),
  );

  server.registerTool(
    "get_rule",
    {
      title: "Get rule",
      description: "Get one automation rule by ID for one inbox account.",
      inputSchema: {
        ...mcpAccountSelectorShape,
        id: z.string(),
      },
      annotations: { ...readOnlyAnnotations, title: "Get rule" },
    },
    runTool("get_rule", "mcp:read", async (args) => {
      const emailAccount = await resolveMcpEmailAccount({
        userId,
        ...accountSelector(args),
      });
      const rule = await prisma.rule.findFirst({
        where: { id: String(args.id), emailAccountId: emailAccount.id },
        select: apiRuleSelect,
      });

      if (!rule) {
        throw new Error("Rule not found for the selected email account.");
      }

      return {
        emailAccount,
        rule: serializeRule(rule),
      };
    }),
  );

  server.registerTool(
    "create_rule",
    {
      title: "Create rule",
      description: "Create an automation rule for one inbox account.",
      inputSchema: {
        ...mcpAccountSelectorShape,
        rule: ruleRequestBodySchema,
      },
      annotations: { ...ruleWriteAnnotations, title: "Create rule" },
    },
    runTool("create_rule", "mcp:write", async (args) => {
      const emailAccount = await resolveMcpEmailAccount({
        userId,
        ...accountSelector(args),
      });
      const ruleInput = toRuleWriteInput(
        ruleRequestBodySchema.parse(args.rule),
      );
      const scopedLogger = toolLogger.with({
        emailAccountId: emailAccount.id,
      });

      await assertCanUseDigestsIfNeeded(userId, ruleInput.actions);

      const createdRule = await createRule({
        result: {
          name: ruleInput.name,
          condition: ruleInput.condition,
          actions: ruleInput.actions,
        },
        emailAccountId: emailAccount.id,
        provider: emailAccount.provider,
        runOnThreads: ruleInput.runOnThreads,
        logger: scopedLogger,
      });

      const storedRule = await prisma.rule.findUnique({
        where: { id: createdRule.id },
        select: apiRuleSelect,
      });

      if (!storedRule) {
        throw new Error("Created rule could not be loaded.");
      }

      return {
        emailAccount,
        rule: serializeRule(storedRule),
      };
    }),
  );

  server.registerTool(
    "update_rule",
    {
      title: "Update rule",
      description: "Replace an automation rule for one inbox account.",
      inputSchema: {
        ...mcpAccountSelectorShape,
        id: z.string(),
        rule: ruleRequestBodySchema,
      },
      annotations: { ...ruleWriteAnnotations, title: "Update rule" },
    },
    runTool("update_rule", "mcp:write", async (args) => {
      const emailAccount = await resolveMcpEmailAccount({
        userId,
        ...accountSelector(args),
      });
      const existingRule = await prisma.rule.findFirst({
        where: { id: String(args.id), emailAccountId: emailAccount.id },
        select: { id: true, actions: { select: { type: true } } },
      });

      if (!existingRule) {
        throw new Error("Rule not found for the selected email account.");
      }

      const ruleInput = toRuleWriteInput(
        ruleRequestBodySchema.parse(args.rule),
      );
      const scopedLogger = toolLogger.with({
        emailAccountId: emailAccount.id,
        ruleId: String(args.id),
      });

      await assertCanUseDigestsIfNeeded(
        userId,
        ruleInput.actions,
        existingRule.actions,
      );

      await updateRule({
        ruleId: String(args.id),
        result: {
          name: ruleInput.name,
          condition: ruleInput.condition,
          actions: ruleInput.actions,
        },
        emailAccountId: emailAccount.id,
        provider: emailAccount.provider,
        logger: scopedLogger,
        runOnThreads: ruleInput.runOnThreads,
      });

      const updatedRule = await prisma.rule.findFirst({
        where: { id: String(args.id), emailAccountId: emailAccount.id },
        select: apiRuleSelect,
      });

      if (!updatedRule) {
        throw new Error("Updated rule could not be loaded.");
      }

      return {
        emailAccount,
        rule: serializeRule(updatedRule),
      };
    }),
  );

  server.registerTool(
    "delete_rule",
    {
      title: "Delete rule",
      description: "Delete an automation rule for one inbox account.",
      inputSchema: {
        ...mcpAccountSelectorShape,
        id: z.string(),
      },
      annotations: { ...destructiveAnnotations, title: "Delete rule" },
    },
    runTool("delete_rule", "mcp:write", async (args) => {
      const emailAccount = await resolveMcpEmailAccount({
        userId,
        ...accountSelector(args),
      });
      const existingRule = await prisma.rule.findFirst({
        where: { id: String(args.id), emailAccountId: emailAccount.id },
        select: { groupId: true },
      });

      if (!existingRule) {
        throw new Error("Rule not found for the selected email account.");
      }

      await deleteRule({
        emailAccountId: emailAccount.id,
        ruleId: String(args.id),
        groupId: existingRule.groupId,
      });

      return {
        deleted: true,
        emailAccount,
        id: String(args.id),
      };
    }),
  );

  server.registerTool(
    "get_stats_by_period",
    {
      title: "Get stats by period",
      description: "Get email statistics grouped by day, week, month, or year.",
      inputSchema: {
        ...mcpAccountSelectorShape,
        period: z.enum(["day", "week", "month", "year"]).optional(),
        fromDate: z.number().int().optional(),
        toDate: z.number().int().optional(),
      },
      annotations: { ...readOnlyAnnotations, title: "Get stats by period" },
    },
    runTool("get_stats_by_period", "mcp:read", async (args) => {
      const emailAccount = await resolveMcpEmailAccount({
        userId,
        ...accountSelector(args),
      });
      const result = await getStatsByPeriod({
        period:
          args.period === "day" ||
          args.period === "week" ||
          args.period === "month" ||
          args.period === "year"
            ? args.period
            : "week",
        fromDate: typeof args.fromDate === "number" ? args.fromDate : undefined,
        toDate: typeof args.toDate === "number" ? args.toDate : undefined,
        emailAccountId: emailAccount.id,
      });

      return {
        emailAccount,
        ...result,
      };
    }),
  );

  server.registerTool(
    "get_response_time_stats",
    {
      title: "Get response time stats",
      description: "Get response time analytics for one inbox account.",
      inputSchema: {
        ...mcpAccountSelectorShape,
        fromDate: z.number().int().optional(),
        toDate: z.number().int().optional(),
      },
      annotations: { ...readOnlyAnnotations, title: "Get response time stats" },
    },
    runTool("get_response_time_stats", "mcp:read", async (args) => {
      const emailAccount = await resolveMcpEmailAccount({
        userId,
        ...accountSelector(args),
      });
      const scopedLogger = toolLogger.with({
        emailAccountId: emailAccount.id,
      });
      const emailProvider = await createEmailProvider({
        emailAccountId: emailAccount.id,
        provider: emailAccount.provider,
        logger: scopedLogger,
      });
      const result = await getResponseTimeStats({
        fromDate: typeof args.fromDate === "number" ? args.fromDate : undefined,
        toDate: typeof args.toDate === "number" ? args.toDate : undefined,
        emailAccountId: emailAccount.id,
        emailProvider,
        logger: scopedLogger,
      });

      return {
        emailAccount,
        ...serializeResponseTimeStats(result),
      };
    }),
  );

  registerMailClient(server, session, toolLogger);

  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });

  await server.connect(transport);

  return transport.handleRequest(await withSupportedProtocolVersion(request));
}

// The SDK answers 400 to any protocol version it does not know, which makes
// clients on a newer spec revision fail to connect. Our tools behave the same
// across revisions, so serve them at the newest version the SDK supports.
async function withSupportedProtocolVersion(request: Request) {
  const version = request.headers.get("mcp-protocol-version");
  if (!version || SUPPORTED_PROTOCOL_VERSIONS.includes(version)) return request;

  // Built from plain parts: the request Next.js passes in cannot be cloned
  // with `new Request(request, init)` (it throws on a private-field check).
  const headers = new Headers();
  request.headers.forEach((value, key) => headers.set(key, value));
  headers.set("mcp-protocol-version", LATEST_PROTOCOL_VERSION);
  return new Request(request.url, {
    method: request.method,
    headers,
    body: await request.text(),
  });
}

function createToolResult(data: ToolResultData) {
  // Pictures go back as an image block so the AI can look at them.
  const { imageBase64, imageMimeType, ...rest } = data;
  const image =
    typeof imageBase64 === "string" && typeof imageMimeType === "string"
      ? [
          {
            type: "image" as const,
            data: imageBase64,
            mimeType: imageMimeType,
          },
        ]
      : [];
  return {
    content: [
      { type: "text" as const, text: JSON.stringify(rest, null, 2) },
      ...image,
    ],
    structuredContent: rest,
  };
}

function serializeResponseTimeStats(
  result: Awaited<ReturnType<typeof getResponseTimeStats>>,
) {
  return {
    ...result,
    trend: result.trend.map((entry) => ({
      ...entry,
      periodDate: entry.periodDate.toISOString(),
    })),
  };
}

function assertMcpScope(
  scopes: string[],
  required: (typeof MCP_SCOPES)[number],
) {
  if (!scopes.includes(required))
    throw new Error(`Missing required permission: ${required}`);
}

function accountSelector(args: Record<string, unknown>) {
  return {
    emailAccountId:
      typeof args.emailAccountId === "string" ? args.emailAccountId : undefined,
    emailAddress:
      typeof args.emailAddress === "string" ? args.emailAddress : undefined,
  };
}

function emailAccountLogFields(data: ToolResultData) {
  const emailAccount = data.emailAccount;
  if (
    !emailAccount ||
    typeof emailAccount !== "object" ||
    !("id" in emailAccount) ||
    typeof emailAccount.id !== "string"
  ) {
    return {};
  }
  return { emailAccountId: emailAccount.id };
}

function optionalStrings<K extends string>(
  args: Record<string, unknown>,
  keys: K[],
) {
  const out: Partial<Record<K, string>> = {};
  for (const key of keys) {
    const value = args[key];
    if (typeof value === "string") out[key] = value;
  }
  return out;
}
