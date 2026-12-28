import { z } from "zod";

const endpointSchema = z.object({
  host: z.string().trim().min(1).max(253),
  port: z.number().int().min(1).max(65_535),
  security: z.enum(["tls", "starttls"]),
});

export const imapServersSchema = z.object({
  imap: endpointSchema,
  smtp: endpointSchema,
});

export const discoverImapBody = z.object({
  email: z.string().trim().email().max(254),
});

export const linkImapMailboxBody = z.object({
  email: z.string().trim().email().max(254),
  password: z.string().min(1).max(1024),
  // Only sent when the person opened "Server settings".
  servers: imapServersSchema.optional(),
});
export type LinkImapMailboxBody = z.infer<typeof linkImapMailboxBody>;

export const reconnectImapMailboxBody = z.object({
  emailAccountId: z.string().min(1),
  password: z.string().min(1).max(1024),
  servers: imapServersSchema.optional(),
});
export type ReconnectImapMailboxBody = z.infer<typeof reconnectImapMailboxBody>;
