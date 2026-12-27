import { resolveMx, resolveSrv } from "node:dns/promises";
import type { EndpointSettings } from "@/utils/imap/connection";

export type ServerCandidate = {
  imap: EndpointSettings;
  smtp: EndpointSettings;
};

export type DiscoveryNote =
  | "app_password"
  | "switch_on_imap"
  | "authorization_code";

export type Discovery = {
  candidates: ServerCandidate[];
  source: "known" | "mx" | "srv" | "none";
  provider?: string;
  note?: DiscoveryNote;
};

type KnownProvider = {
  id: string;
  domains: string[];
  /** The end of the host names in the domain's MX records. */
  mxSuffixes: string[];
  /** Tried in order; the first that answers wins. */
  candidates: ServerCandidate[];
  note?: DiscoveryNote;
};

const tls = (host: string, port: number): EndpointSettings => ({
  host,
  port,
  security: "tls",
});
const startTls = (host: string, port: number): EndpointSettings => ({
  host,
  port,
  security: "starttls",
});

const KNOWN_PROVIDERS: KnownProvider[] = [
  {
    id: "263",
    domains: ["263.net", "263.net.cn", "x263.net"],
    mxSuffixes: ["263xmail.com"],
    candidates: [
      { imap: tls("imap.263.net", 993), smtp: tls("smtp.263.net", 465) },
      // Outside China the same mailbox answers on the "w" servers.
      { imap: tls("imapw.263.net", 993), smtp: tls("smtpw.263.net", 465) },
    ],
  },
  {
    id: "alibaba",
    domains: [],
    mxSuffixes: ["mxhichina.com", "qiye.aliyun.com"],
    // The regional addresses of Alibaba Mail's help page: China first, then
    // Singapore, Germany and the United States.
    candidates: [
      {
        imap: tls("imap.qiye.aliyun.com", 993),
        smtp: tls("smtp.qiye.aliyun.com", 465),
      },
      {
        imap: tls("imap.sg.aliyun.com", 993),
        smtp: tls("smtp.sg.aliyun.com", 465),
      },
      {
        imap: tls("imap.de.alibabacloud.com", 993),
        smtp: tls("smtp.de.alibabacloud.com", 465),
      },
      {
        imap: tls("imap.us.alibabacloud.com", 993),
        smtp: tls("smtp.us.alibabacloud.com", 465),
      },
    ],
  },
  {
    id: "qq",
    domains: ["qq.com", "foxmail.com"],
    mxSuffixes: [],
    candidates: [
      { imap: tls("imap.qq.com", 993), smtp: tls("smtp.qq.com", 465) },
    ],
    note: "authorization_code",
  },
  {
    id: "163",
    domains: ["163.com"],
    mxSuffixes: [],
    candidates: [
      { imap: tls("imap.163.com", 993), smtp: tls("smtp.163.com", 465) },
    ],
    note: "authorization_code",
  },
  {
    id: "126",
    domains: ["126.com"],
    mxSuffixes: [],
    candidates: [
      { imap: tls("imap.126.com", 993), smtp: tls("smtp.126.com", 465) },
    ],
    note: "authorization_code",
  },
  {
    id: "yahoo",
    domains: ["yahoo.com", "ymail.com", "rocketmail.com"],
    mxSuffixes: ["yahoodns.net"],
    candidates: [
      {
        imap: tls("imap.mail.yahoo.com", 993),
        smtp: tls("smtp.mail.yahoo.com", 465),
      },
    ],
    note: "app_password",
  },
  {
    id: "icloud",
    domains: ["icloud.com", "me.com", "mac.com"],
    mxSuffixes: [],
    candidates: [
      {
        imap: tls("imap.mail.me.com", 993),
        smtp: startTls("smtp.mail.me.com", 587),
      },
    ],
    note: "app_password",
  },
  {
    id: "fastmail",
    domains: ["fastmail.com", "fastmail.fm"],
    mxSuffixes: ["messagingengine.com"],
    candidates: [
      {
        imap: tls("imap.fastmail.com", 993),
        smtp: tls("smtp.fastmail.com", 465),
      },
    ],
    note: "app_password",
  },
];

type Resolvers = {
  resolveMx?: (
    domain: string,
  ) => Promise<Array<{ exchange: string; priority: number }>>;
  resolveSrv?: (
    name: string,
  ) => Promise<
    Array<{ name: string; port: number; priority: number; weight: number }>
  >;
};

/**
 * Finds the mail servers for an address: the list of known providers by
 * domain, then the domain's MX record matched against that list, then the
 * standard SRV records. When nothing is found the caller asks for settings.
 */
export async function discoverMailServers(
  email: string,
  resolvers: Resolvers = {},
): Promise<Discovery> {
  const domain = email.split("@")[1]?.trim().toLowerCase();
  if (!domain) return { candidates: [], source: "none" };

  const byDomain = KNOWN_PROVIDERS.find((p) =>
    p.domains.some((d) => domain === d || domain.endsWith(`.${d}`)),
  );
  if (byDomain) return known(byDomain, "known");

  const mx = await (resolvers.resolveMx ?? resolveMx)(domain).catch(() => []);
  const hosts = mx
    .sort((a, b) => a.priority - b.priority)
    .map((record) => record.exchange.toLowerCase().replace(/\.$/, ""));
  for (const host of hosts) {
    const byMx = KNOWN_PROVIDERS.find((p) =>
      p.mxSuffixes.some(
        (suffix) => host === suffix || host.endsWith(`.${suffix}`),
      ),
    );
    if (byMx) return known(byMx, "mx");
  }

  const lookup = resolvers.resolveSrv ?? resolveSrv;
  const [imap, smtp] = await Promise.all([
    firstSrv(lookup, `_imaps._tcp.${domain}`),
    firstSrv(lookup, `_submissions._tcp.${domain}`),
  ]);
  if (imap && smtp) {
    return {
      source: "srv",
      candidates: [
        { imap: tls(imap.name, imap.port), smtp: tls(smtp.name, smtp.port) },
      ],
    };
  }
  return { candidates: [], source: "none" };
}

function known(provider: KnownProvider, source: "known" | "mx"): Discovery {
  return {
    candidates: provider.candidates,
    source,
    provider: provider.id,
    note: provider.note,
  };
}

async function firstSrv(
  lookup: NonNullable<Resolvers["resolveSrv"]>,
  name: string,
) {
  const records = await lookup(name).catch(() => []);
  const usable = records
    .filter((r) => r.name && r.name !== ".")
    .sort((a, b) => a.priority - b.priority || b.weight - a.weight);
  const first = usable[0];
  return first
    ? { name: first.name.replace(/\.$/, ""), port: first.port }
    : null;
}
