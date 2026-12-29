import { existsSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import {
  mailClientManifestSchema,
  type MailClientManifest,
} from "@/utils/mcp/mail-client-contract";

// The mail client UI is built separately and is absent from most deployments.
const bundleDirectory = path.join(process.cwd(), "generated/mcp-app");
const manifestPath = path.join(bundleDirectory, "manifest.json");

let manifest: MailClientManifest | null | undefined;
let html: Promise<string> | undefined;

function getManifest() {
  if (manifest === undefined)
    manifest = existsSync(manifestPath)
      ? mailClientManifestSchema.parse(
          JSON.parse(readFileSync(manifestPath, "utf8")),
        )
      : null;
  return manifest;
}

export function getMailClientResourceUri() {
  return getManifest()?.resourceUri ?? null;
}

export function mailClientSupportsTwoCallSend() {
  return getManifest()?.sendFlow === "two-call";
}

export function readMailClientHtml() {
  html ??= readFile(path.join(bundleDirectory, "mail.html"), "utf8").catch(
    (error) => {
      html = undefined;
      throw error;
    },
  );
  return html;
}
