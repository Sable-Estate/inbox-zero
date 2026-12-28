import {
  isBlockedIpAddress,
  isInternalHostname,
  normalizeHostname,
} from "@inboxzero/network/host-policy";
import { resolveHostAddresses } from "@inboxzero/network/pinned-dns";
import { ImapConnectionError } from "@/utils/imap/errors";

export type ResolvedAddress = { address: string; family: 4 | 6 };

/**
 * Only tests pass this. The checks below are the same ones the MCP fetch uses;
 * each switch lifts one of them for a server running on 127.0.0.1.
 */
export type ImapNetwork = {
  resolve?: (host: string) => Promise<ResolvedAddress[]>;
  allowPrivateAddresses?: boolean;
  allowAnyPort?: boolean;
  tlsCa?: string;
};

/**
 * Resolves once, refuses the name when any answer is private or internal, and
 * returns the address the caller must connect to. Connecting to the returned
 * address (not the name) is what stops a name that changes its answer between
 * the check and the connection.
 */
export async function resolvePublicAddress(
  host: string,
  network: ImapNetwork = {},
  server: "imap" | "smtp" = "imap",
): Promise<ResolvedAddress> {
  const normalized = normalizeHostname(host);
  const refuse = () =>
    new ImapConnectionError("server_not_reached", server, "address");
  if (!normalized) throw refuse();
  if (!network.allowPrivateAddresses && isInternalHostname(normalized)) {
    throw refuse();
  }

  let addresses: ResolvedAddress[];
  try {
    addresses = network.resolve
      ? await network.resolve(normalized)
      : await resolveHostAddresses(normalized);
  } catch {
    throw new ImapConnectionError("server_not_reached", server);
  }
  const first = addresses[0];
  if (!first) throw new ImapConnectionError("server_not_reached", server);
  if (
    !network.allowPrivateAddresses &&
    addresses.some((result) => isBlockedIpAddress(result.address))
  ) {
    throw refuse();
  }
  return first;
}
