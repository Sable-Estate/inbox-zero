import { collaboraOrigin, type CollaboraConfig } from "./config";

const CACHE_MS = 60 * 60 * 1000;

type KeyPart = { modulus: string; exponent: string };
export type ProofKey = { current: KeyPart; old?: KeyPart };

export type CollaboraDiscovery = {
  /** The editor page address for a file type and action, on the public address. */
  actionUrl: (ext: string, action: "edit" | "view") => string | null;
  proofKey: ProofKey | null;
};

let cached: { at: number; key: string; value: CollaboraDiscovery } | null =
  null;

/** The editor's /hosting/discovery answer, kept for an hour. */
export async function getCollaboraDiscovery(
  config: CollaboraConfig,
  {
    fetchFn = fetch,
    now = Date.now(),
    fresh = false,
  }: { fetchFn?: typeof fetch; now?: number; fresh?: boolean } = {},
): Promise<CollaboraDiscovery> {
  const key = `${config.internalUrl}|${config.publicUrl}`;
  if (!fresh && cached && cached.key === key && now - cached.at < CACHE_MS)
    return cached.value;
  const response = await fetchFn(`${config.internalUrl}/hosting/discovery`, {
    signal: AbortSignal.timeout(10_000),
    redirect: "error",
  });
  if (!response.ok)
    throw new Error(
      `The editor did not answer discovery (${response.status}).`,
    );
  const value = parseDiscovery(await response.text(), config);
  cached = { at: now, key, value };
  return value;
}

const REFRESH_GAP_MS = 60 * 1000;

/**
 * Asks the editor again, at most once a minute: for a proof signature that
 * does not fit the key we hold (the editor may have a new key).
 */
export async function refreshCollaboraDiscovery(
  config: CollaboraConfig,
  { fetchFn, now = Date.now() }: { fetchFn?: typeof fetch; now?: number } = {},
) {
  if (cached && now - cached.at < REFRESH_GAP_MS) return cached.value;
  return getCollaboraDiscovery(config, { fetchFn, now, fresh: true });
}

function parseDiscovery(
  xml: string,
  config: CollaboraConfig,
): CollaboraDiscovery {
  const actions = new Map<string, string>();
  for (const tag of xml.match(/<action\b[^>]*>/g) ?? []) {
    const attrs = attributes(tag);
    if (attrs.ext && attrs.name && attrs.urlsrc)
      actions.set(`${attrs.ext}:${attrs.name}`, toPublic(attrs.urlsrc, config));
  }
  const proofTag = xml.match(/<proof-key\b[^>]*>/)?.[0];
  let proofKey: ProofKey | null = null;
  if (proofTag) {
    const p = attributes(proofTag);
    if (p.modulus && p.exponent)
      proofKey = {
        current: { modulus: p.modulus, exponent: p.exponent },
        ...(p.oldmodulus && p.oldexponent
          ? { old: { modulus: p.oldmodulus, exponent: p.oldexponent } }
          : {}),
      };
  }
  return {
    actionUrl: (ext, action) => actions.get(`${ext}:${action}`) ?? null,
    proofKey,
  };
}

function attributes(tag: string) {
  const out: Record<string, string> = {};
  for (const match of tag.matchAll(/([\w-]+)="([^"]*)"/g))
    out[match[1]] = match[2].replaceAll("&amp;", "&");
  return out;
}

function toPublic(urlsrc: string, config: CollaboraConfig) {
  return `${collaboraOrigin(config)}${urlsrc.slice(new URL(urlsrc).origin.length)}`;
}
