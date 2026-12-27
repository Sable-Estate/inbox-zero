import { z } from "zod";

export const mailPermissionsSchema = z.object({
  read: z.boolean(),
  write: z.boolean(),
  send: z.boolean(),
  settingsUrl: z.string().url(),
});

export const mailFolderSchema = z.string().min(1).max(1024);
const navigationItemSchema = z.object({
  id: z.string(),
  name: z.string(),
  kind: z.enum(["label", "folder"]),
  total: z.number().optional(),
  unread: z.number().optional(),
});
export const mailAccountSchema = z.object({
  id: z.string(),
  email: z.string(),
  name: z.string().nullable(),
  provider: z.string(),
});
export const mailAttachmentSchema = z.object({
  attachmentId: z.string(),
  filename: z.string(),
  mimeType: z.string(),
  size: z.number(),
  inline: z.boolean().optional(),
});
export const mailMessageSchema = z.object({
  id: z.string(),
  threadId: z.string(),
  subject: z.string(),
  from: z.string(),
  to: z.string(),
  cc: z.string(),
  replyTo: z.string(),
  date: z.string(),
  snippet: z.string(),
  body: z.string(),
  html: z.string().nullable().optional(),
  unread: z.boolean(),
  draftId: z.string().nullable(),
  attachments: z.array(mailAttachmentSchema).optional(),
});
export const mailboxPageSchema = z.object({
  permissions: mailPermissionsSchema,
  emailAccount: mailAccountSchema,
  threads: z.array(
    z.object({ id: z.string(), messages: z.array(mailMessageSchema) }),
  ),
  nextPageToken: z.string().nullable(),
  navigation: z
    .object({
      items: z.array(navigationItemSchema),
      counts: z.array(
        z.object({
          id: z.string(),
          systemType: z.string().optional(),
          total: z.number(),
          unread: z.number(),
        }),
      ),
      unavailable: z.boolean(),
    })
    .optional(),
});
export const threadPageSchema = z.object({
  permissions: mailPermissionsSchema,
  emailAccount: mailAccountSchema,
  threadId: z.string(),
  messages: z.array(mailMessageSchema),
});
export const editorSchema = z.object({
  emailAccountId: z.string().min(1),
  to: z.string().trim().min(1),
  cc: z.string().optional(),
  subject: z.string().trim().min(1).max(10_000),
  body: z.string().min(1).max(1_000_000),
  replyToMessageId: z.string().optional(),
  draftId: z.string().optional(),
});
export type MailMessage = z.infer<typeof mailMessageSchema>;
export type MailAttachment = z.infer<typeof mailAttachmentSchema>;
export type EditorInput = z.infer<typeof editorSchema>;
export type MailFolder = z.infer<typeof mailFolderSchema>;

/**
 * What the installed viewer declares in its manifest.json. Its source is
 * packages/raven-viewer.
 *
 * `sendFlow: "two-call"` means one press of Send makes both calls itself, with
 * no second question to the user:
 *   1. send_mail without confirmationId: nothing is sent; the result has
 *      `sent: false`, a `preview` and a `confirmationId`.
 *   2. send_mail again with the same content and that confirmationId: the
 *      result has `sent: true` and the send's `status`.
 * send_mail is offered only when the installed screen declares this.
 */
export const mailClientManifestSchema = z.object({
  resourceUri: z.string(),
  sendFlow: z.literal("two-call").optional(),
});
export type MailClientManifest = z.infer<typeof mailClientManifestSchema>;

/**
 * What the viewer's own tools answer. The viewer (packages/raven-viewer) takes
 * only these types from this file; the server builds the answers.
 */
export const viewerPlaceSchema = z.enum([
  "today",
  "emails",
  "files",
  "messages",
  "projects",
]);
export type ViewerPlace = z.infer<typeof viewerPlaceSchema>;

export const viewerInboxThreadSchema = z.object({
  id: z.string(),
  emailAccountId: z.string(),
  mailbox: z.string(),
  subject: z.string(),
  from: z.string(),
  snippet: z.string(),
  date: z.string(),
  unread: z.boolean(),
  messageCount: z.number(),
});
export const viewerInboxPageSchema = z.object({
  permissions: mailPermissionsSchema,
  appUrl: z.string(),
  accounts: z.array(mailAccountSchema),
  threads: z.array(viewerInboxThreadSchema),
  pageTokens: z.record(z.string(), z.string()),
  failedAccounts: z.array(z.string()),
});
export type ViewerInboxThread = z.infer<typeof viewerInboxThreadSchema>;
export type ViewerInboxPage = z.infer<typeof viewerInboxPageSchema>;

export const viewerTodayRowSchema = z.object({
  key: z.string(),
  kind: z.enum(["answer", "meeting", "waiting", "chat"]),
  title: z.string(),
  subject: z.string(),
  preview: z.string(),
  at: z.string().nullable(),
  lateDays: z.number().nullable(),
  emailAccountId: z.string(),
  threadId: z.string().nullable(),
  link: z.string().nullable(),
});
export const viewerTodayPageSchema = z.object({
  permissions: mailPermissionsSchema,
  appUrl: z.string(),
  answer: z.array(viewerTodayRowSchema),
  answerMore: z.boolean(),
  meetings: z.array(viewerTodayRowSchema),
  waiting: z.array(viewerTodayRowSchema),
  failedAccounts: z.array(z.string()),
});
export type ViewerTodayRow = z.infer<typeof viewerTodayRowSchema>;
export type ViewerTodayPage = z.infer<typeof viewerTodayPageSchema>;

export const viewerFileEntrySchema = z.object({
  id: z.string(),
  name: z.string(),
  kind: z.enum(["folder", "file", "space"]),
  source: z.enum(["raven", "team", "linked"]),
  sourceLabel: z.string(),
  size: z.number().nullable(),
  updatedAt: z.string().nullable(),
  mimeType: z.string().nullable(),
  emailAccountId: z.string(),
  spaceId: z.string().nullable(),
  link: z.string().nullable(),
  editUrl: z.string().nullable(),
  canShare: z.boolean(),
});
export const viewerFilesPageSchema = z.object({
  permissions: mailPermissionsSchema,
  appUrl: z.string(),
  entries: z.array(viewerFileEntrySchema),
  nextMarker: z.string().nullable(),
  /** The folder these entries are in; both empty at the top. */
  spaceId: z.string().nullable(),
  folderId: z.string().nullable(),
  message: z.string().nullable(),
});
export const viewerFileChunkSchema = z.object({
  name: z.string(),
  mimeType: z.string(),
  size: z.number(),
  offset: z.number(),
  dataBase64: z.string(),
  done: z.boolean(),
});
export const viewerShareSchema = z.object({
  url: z.string(),
  expiresAt: z.string(),
});
export type ViewerFileEntry = z.infer<typeof viewerFileEntrySchema>;
export type ViewerFilesPage = z.infer<typeof viewerFilesPageSchema>;
export type ViewerFileChunk = z.infer<typeof viewerFileChunkSchema>;
export type ViewerShare = z.infer<typeof viewerShareSchema>;

export const viewerRowSchema = z.object({
  id: z.string(),
  title: z.string(),
  detail: z.string(),
  at: z.string().nullable(),
  link: z.string().nullable(),
  emailAccountId: z.string().nullable(),
});
export const viewerListPageSchema = z.object({
  permissions: mailPermissionsSchema,
  appUrl: z.string(),
  rows: z.array(viewerRowSchema),
  message: z.string().nullable(),
});
export type ViewerRow = z.infer<typeof viewerRowSchema>;
export type ViewerListPage = z.infer<typeof viewerListPageSchema>;

/** What open_raven hands to the viewer. */
export const viewerLaunchSchema = z.object({
  place: viewerPlaceSchema,
  query: z.string().nullable(),
  itemId: z.string().nullable(),
  emailAccountId: z.string().nullable(),
  permissions: mailPermissionsSchema,
  appUrl: z.string(),
});
export type ViewerLaunch = z.infer<typeof viewerLaunchSchema>;
