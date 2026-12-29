import {
  type ImapAccountSettings,
  testMailboxConnection,
} from "@/utils/imap/connection";
import { type Discovery, discoverMailServers } from "@/utils/imap/discovery";
import type { ImapFailure } from "@/utils/imap/errors";
import type { ImapNetwork } from "@/utils/imap/network";
import type { Logger } from "@/utils/logger";

export type ImapLinkResult =
  | { ok: true; settings: ImapAccountSettings; discovery: Discovery }
  | {
      ok: false;
      failed: ImapFailure | "settings_needed";
      server?: "imap" | "smtp";
      discovery: Discovery;
    };

/**
 * Finds the servers for the address (unless the person gave them) and tries
 * both before anything is saved. When a provider has more than one set of
 * servers, the next set is tried when the one before did not answer.
 */
export async function testAndResolveMailbox({
  email,
  password,
  servers,
  network,
  logger,
  discover = discoverMailServers,
}: {
  email: string;
  password: string;
  servers?: Pick<ImapAccountSettings, "imap" | "smtp">;
  network?: ImapNetwork;
  logger: Logger;
  discover?: typeof discoverMailServers;
}): Promise<ImapLinkResult> {
  const discovery: Discovery = servers
    ? { candidates: [servers], source: "known" }
    : await discover(email);
  if (discovery.candidates.length === 0) {
    return { ok: false, failed: "settings_needed", discovery };
  }

  let failure: { failed: ImapFailure; server: "imap" | "smtp" } | null = null;
  for (const candidate of discovery.candidates) {
    const settings: ImapAccountSettings = {
      username: email,
      password,
      ...candidate,
    };
    const result = await testMailboxConnection(settings, { network, logger });
    if (result.ok) return { ok: true, settings, discovery };
    // A server that answered is more telling than one that did not.
    if (!failure || failure.failed === "server_not_reached") {
      failure = { failed: result.failed, server: result.server };
    }
    if (result.failed === "throttled") break;
  }
  return { ok: false, ...(failure as NonNullable<typeof failure>), discovery };
}
