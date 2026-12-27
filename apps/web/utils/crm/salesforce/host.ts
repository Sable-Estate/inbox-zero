const ALLOWED_SUFFIXES = [
  ".salesforce.com",
  ".force.com",
  ".salesforce-setup.com",
  ".cloudforce.com",
];

export const LOGIN_HOSTS = {
  production: "https://login.salesforce.com",
  sandbox: "https://test.salesforce.com",
} as const;

export type SalesforceOrgKind = keyof typeof LOGIN_HOSTS;

// An instance address comes back from Salesforce's token answer and is stored,
// so it only counts when it points at Salesforce's own domains.
export function parseInstanceUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("Instance address is not a valid address");
  }
  if (url.protocol !== "https:")
    throw new Error("Instance address must be https");
  if (url.username || url.password || url.port) {
    throw new Error("Instance address must be a plain host");
  }
  const host = url.hostname.toLowerCase();
  if (!ALLOWED_SUFFIXES.some((suffix) => host.endsWith(suffix))) {
    throw new Error("Instance address is outside Salesforce's domains");
  }
  return `https://${host}`;
}
