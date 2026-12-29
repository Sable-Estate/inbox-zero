export function buildManifest(address: string) {
  const origin = new URL(address).origin;
  return {
    manifest_version: 3,
    name: "Read status for Gmail",
    version: "1.0.0",
    description:
      "Shows when mail written in Gmail has been read. Adds a tiny picture when you send.",
    icons: { "128": "icon.png" },
    // Chrome will say this reads mail.google.com; no smaller permission exists.
    content_scripts: [
      {
        matches: ["https://mail.google.com/*"],
        js: ["content.js"],
        run_at: "document_idle",
      },
    ],
    // Our own origin: requests to it carry the person's sign-in.
    host_permissions: [`${origin}/*`],
    background: { service_worker: "background.js" },
  };
}
