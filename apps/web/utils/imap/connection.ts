import { ImapFlow, type ImapFlowOptions } from "imapflow";
import nodemailer from "nodemailer";
import { BRAND_NAME } from "@/utils/branding";
import type Mail from "nodemailer/lib/mailer";
import type { Logger } from "@/utils/logger";
import {
  classifyImapError,
  ImapConnectionError,
  type ImapFailure,
} from "@/utils/imap/errors";
import { type ImapNetwork, resolvePublicAddress } from "@/utils/imap/network";

export type EndpointSettings = {
  host: string;
  port: number;
  security: "tls" | "starttls";
};

export type ImapAccountSettings = {
  username: string;
  password: string;
  imap: EndpointSettings;
  smtp: EndpointSettings;
};

export type ImapClientLike = Pick<ImapFlow, "connect" | "close"> &
  Partial<ImapFlow>;

type OpenOptions = {
  network?: ImapNetwork;
  logger?: Logger;
  /** Tests swap the client to see where it would connect. */
  createClient?: (options: ImapFlowOptions) => ImapClientLike;
};

const TLS_PORTS = new Set([993, 465]);
const STARTTLS_PORTS = new Set([587]);
const TIMEOUT_MS = 20_000;

export function assertAllowedEndpoint(
  endpoint: EndpointSettings,
  server: "imap" | "smtp",
  network: ImapNetwork = {},
) {
  const securityOk =
    endpoint.security === "tls" || endpoint.security === "starttls";
  const portOk =
    network.allowAnyPort ||
    (endpoint.security === "tls"
      ? TLS_PORTS.has(endpoint.port)
      : STARTTLS_PORTS.has(endpoint.port));
  if (!securityOk || !portOk) {
    throw new ImapConnectionError("server_not_reached", server, "settings");
  }
}

export async function openImapClient(
  settings: ImapAccountSettings,
  options: OpenOptions = {},
): Promise<ImapFlow> {
  const { imap } = settings;
  assertAllowedEndpoint(imap, "imap", options.network);
  const target = await resolvePublicAddress(imap.host, options.network, "imap");

  const flowOptions: ImapFlowOptions = {
    host: target.address,
    port: imap.port,
    secure: imap.security === "tls",
    doSTARTTLS: imap.security === "starttls" ? true : undefined,
    servername: imap.host,
    auth: { user: settings.username, pass: settings.password },
    tls: {
      servername: imap.host,
      rejectUnauthorized: true,
      minVersion: "TLSv1.2",
      ...(options.network?.tlsCa ? { ca: options.network.tlsCa } : {}),
    },
    // imapflow's own log would carry every command line.
    logger: false,
    disableAutoIdle: true,
    connectionTimeout: TIMEOUT_MS,
    greetingTimeout: TIMEOUT_MS,
    socketTimeout: 5 * 60_000,
    clientInfo: { name: BRAND_NAME },
  };
  const client = (
    options.createClient
      ? options.createClient(flowOptions)
      : new ImapFlow(flowOptions)
  ) as ImapFlow;
  client.on?.("error", () => {});
  try {
    await client.connect();
  } catch (error) {
    await client.close?.();
    throw classifyImapError(error, "imap");
  }
  return client;
}

export async function createSmtpTransport(
  settings: ImapAccountSettings,
  options: Pick<OpenOptions, "network"> = {},
): Promise<Mail> {
  const { smtp } = settings;
  assertAllowedEndpoint(smtp, "smtp", options.network);
  const target = await resolvePublicAddress(smtp.host, options.network, "smtp");
  return nodemailer.createTransport({
    host: target.address,
    port: smtp.port,
    secure: smtp.security === "tls",
    requireTLS: smtp.security === "starttls",
    name: "localhost",
    auth: { user: settings.username, pass: settings.password },
    tls: {
      servername: smtp.host,
      rejectUnauthorized: true,
      minVersion: "TLSv1.2",
      ...(options.network?.tlsCa ? { ca: options.network.tlsCa } : {}),
    },
    logger: false,
    connectionTimeout: TIMEOUT_MS,
    greetingTimeout: TIMEOUT_MS,
    socketTimeout: TIMEOUT_MS,
  });
}

export type MailboxConnectionResult =
  | { ok: true }
  | { ok: false; failed: ImapFailure; server: "imap" | "smtp" };

/** Tries both servers; the answer names the one that failed and why. */
export async function testMailboxConnection(
  settings: ImapAccountSettings,
  options: OpenOptions = {},
): Promise<MailboxConnectionResult> {
  try {
    const client = await openImapClient(settings, options);
    await client.logout().catch(() => {});
  } catch (error) {
    const failure = classifyImapError(error, "imap");
    options.logger?.info("Mail server test failed", {
      failed: failure.kind,
      server: "imap",
    });
    return { ok: false, failed: failure.kind, server: "imap" };
  }

  let transport: Mail | undefined;
  try {
    transport = await createSmtpTransport(settings, options);
    await transport.verify();
  } catch (error) {
    const failure = classifyImapError(error, "smtp");
    options.logger?.info("Mail server test failed", {
      failed: failure.kind,
      server: "smtp",
    });
    return { ok: false, failed: failure.kind, server: "smtp" };
  } finally {
    transport?.close();
  }
  return { ok: true };
}
