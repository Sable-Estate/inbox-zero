// A small stand-in for the drive, for trials without the real one. It keeps
// made-up files in a temporary folder and answers the few drive calls the
// Raven Drive screens, earlier versions and the document editor use.
//
// Start it with one command, from apps/web:
//
//   node scripts/drive-stand-in.mjs
//
// It prints the settings to put in the app's environment (PDS_DOMAIN_ID,
// PDS_API_KEY, PDS_ENDPOINT, PDS_API_KEY_OWNER_EMAILS, NODE_EXTRA_CA_CERTS).
// The address is https with a certificate of its own, made on start with
// openssl. Pass PORT=4010 to pick the port.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import https from "node:https";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DRIVE_ID = "stand-in-drive";
const USER_ID = "stand-in-user";

/**
 * @param {{ port?: number, tls?: boolean, publicBase?: string, email?: string }} [options]
 */
export async function startDriveStandIn({
  port = 0,
  tls = false,
  publicBase,
  email = "trial@example.test",
} = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "drive-stand-in-"));
  mkdirSync(path.join(dir, "blobs"));
  const files = new Map();
  const uploads = new Map();
  let counter = 0;
  const id = (prefix) => `${prefix}-${++counter}`;

  function blobPath(fileId, revisionId) {
    return path.join(dir, "blobs", `${fileId}.${revisionId}`);
  }

  function addFile({
    name,
    parent = "root",
    content,
    type = "file",
    contentType,
  }) {
    const fileId = id("file");
    const now = new Date().toISOString();
    const entry = {
      file_id: fileId,
      drive_id: DRIVE_ID,
      name,
      type,
      parent_file_id: parent,
      content_type: contentType ?? "application/octet-stream",
      created_at: now,
      updated_at: now,
      size: content?.length ?? 0,
      revisions: [],
    };
    files.set(fileId, entry);
    if (content) addRevision(entry, content);
    return entry;
  }

  function addRevision(entry, content) {
    const revisionId = id("rev");
    writeFileSync(blobPath(entry.file_id, revisionId), content);
    const now = new Date(
      Math.max(Date.now(), Date.parse(entry.updated_at) + 1),
    );
    entry.revisions.push({
      revision_id: revisionId,
      size: content.length,
      created_at: now.toISOString(),
      content_hash: createHash("sha1").update(content).digest("hex"),
    });
    entry.current = revisionId;
    entry.size = content.length;
    entry.updated_at = now.toISOString();
    return revisionId;
  }

  function uniqueName(parent, name) {
    const taken = new Set(
      [...files.values()]
        .filter((f) => f.parent_file_id === parent)
        .map((f) => f.name),
    );
    if (!taken.has(name)) return name;
    const dot = name.lastIndexOf(".");
    const stem = dot > 0 ? name.slice(0, dot) : name;
    const ext = dot > 0 ? name.slice(dot) : "";
    for (let n = 1; ; n++)
      if (!taken.has(`${stem}(${n})${ext}`)) return `${stem}(${n})${ext}`;
  }

  const templates = readTemplates();
  const projects = addFile({ name: "Projects", type: "folder" });
  addFile({
    name: "Meeting notes.docx",
    content: templates.docx,
    contentType:
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  });
  addFile({
    name: "Budget.xlsx",
    content: templates.xlsx,
    contentType:
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  });
  addFile({
    name: "Plan.pptx",
    content: templates.pptx,
    contentType:
      "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  });
  addFile({
    name: "readme.txt",
    content: Buffer.from("A made-up file.\n"),
    contentType: "text/plain",
  });
  addFile({
    name: "Notes.docx",
    parent: projects.file_id,
    content: templates.docx,
    contentType:
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  });

  let origin = publicBase;
  const present = (entry) => ({
    file_id: entry.file_id,
    drive_id: entry.drive_id,
    name: entry.name,
    type: entry.type,
    parent_file_id: entry.parent_file_id,
    content_type: entry.content_type,
    size: entry.size,
    created_at: entry.created_at,
    updated_at: entry.updated_at,
    status: entry.status ?? "available",
    trashed: false,
  });
  const partInfo = (uploadId, numbers) =>
    numbers.map((n) => ({
      part_number: n,
      upload_url: `${origin}/upload/${uploadId}/${n}`,
    }));

  const calls = {
    "/v2/drive/list_my_drives": () => ({
      items: [{ drive_id: DRIVE_ID, drive_type: "normal", owner_type: "user" }],
    }),
    "/v2/drive/list": () => ({ items: [{ drive_id: DRIVE_ID }] }),
    "/v2/drive/get": () => ({
      drive_id: DRIVE_ID,
      total_size: 5 * 1024 ** 3,
      used_size: [...files.values()].reduce((sum, f) => sum + f.size, 0),
    }),
    "/v2/user/search": (body) => ({
      items:
        body.email && body.email.toLowerCase() !== email
          ? []
          : [{ user_id: USER_ID, email, nick_name: "Trial person" }],
    }),
    "/v2/file/list": (body) => ({
      items: [...files.values()]
        .filter(
          (f) =>
            f.parent_file_id === (body.parent_file_id || "root") &&
            f.status !== "uploading",
        )
        .map(present),
      next_marker: "",
    }),
    "/v2/file/get": (body) => present(mustFile(body.file_id)),
    "/v2/file/get_download_url": (body) => {
      const entry = mustFile(body.file_id);
      return {
        url: `${origin}/download/${entry.file_id}/${entry.current}`,
        size: entry.size,
      };
    },
    "/v2/file/create": (body) => {
      const parent = body.parent_file_id || "root";
      if (body.type === "folder")
        return present(
          addFile({
            name: uniqueName(parent, body.name),
            parent,
            type: "folder",
          }),
        );
      const existing = body.file_id ? mustFile(body.file_id) : null;
      const entry =
        existing ??
        Object.assign(
          addFile({
            name: uniqueName(parent, body.name),
            parent,
            contentType: body.content_type,
          }),
          { status: "uploading" },
        );
      const uploadId = id("upload");
      uploads.set(uploadId, {
        fileId: entry.file_id,
        size: body.size,
        parts: new Map(),
      });
      const numbers = (body.part_info_list ?? [{ part_number: 1 }]).map(
        (p) => p.part_number,
      );
      return {
        file_id: entry.file_id,
        upload_id: uploadId,
        part_info_list: partInfo(uploadId, numbers),
      };
    },
    "/v2/file/get_upload_url": (body) => ({
      part_info_list: partInfo(
        body.upload_id,
        body.part_info_list.map((p) => p.part_number),
      ),
    }),
    "/v2/file/complete": (body) => {
      const upload = uploads.get(body.upload_id);
      if (!upload) throw httpError(404, "NotFound.UploadId");
      const entry = mustFile(upload.fileId);
      const content = Buffer.concat(
        [...upload.parts.keys()]
          .sort((a, b) => a - b)
          .map((n) => upload.parts.get(n)),
      );
      if (content.length !== upload.size)
        throw httpError(400, "InvalidParameter.Size");
      addRevision(entry, content);
      entry.status = undefined;
      uploads.delete(body.upload_id);
      return present(entry);
    },
    "/v2/file/list_revision": (body) => ({
      items: [...mustFile(body.file_id).revisions]
        .reverse()
        .map((r) => ({ ...r, file_id: body.file_id })),
    }),
    "/v2/file/get_revision": (body) => {
      const entry = mustFile(body.file_id);
      const revision = entry.revisions.find(
        (r) => r.revision_id === body.revision_id,
      );
      if (!revision) throw httpError(404, "NotFound.Revision");
      return {
        ...revision,
        file_id: entry.file_id,
        url: `${origin}/download/${entry.file_id}/${revision.revision_id}`,
      };
    },
    "/v2/file/restore_revision": (body) => {
      const entry = mustFile(body.file_id);
      const revision = entry.revisions.find(
        (r) => r.revision_id === body.revision_id,
      );
      if (!revision) throw httpError(404, "NotFound.Revision");
      addRevision(
        entry,
        readFileSync(blobPath(entry.file_id, revision.revision_id)),
      );
      return present(entry);
    },
  };

  function mustFile(fileId) {
    const entry = files.get(fileId);
    if (!entry) throw httpError(404, "NotFound.File");
    return entry;
  }

  const handler = async (req, res) => {
    try {
      const url = new URL(req.url, "http://stand-in");
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const raw = Buffer.concat(chunks);
      if (req.method === "PUT" && url.pathname.startsWith("/upload/")) {
        const [, , uploadId, part] = url.pathname.split("/");
        const upload = uploads.get(uploadId);
        if (!upload) throw httpError(404, "NotFound.UploadId");
        upload.parts.set(Number(part), raw);
        res.writeHead(200).end();
        return;
      }
      if (req.method === "GET" && url.pathname.startsWith("/download/")) {
        const [, , fileId, revisionId] = url.pathname.split("/");
        const content = readFileSync(blobPath(fileId, revisionId));
        res
          .writeHead(200, {
            "content-length": content.length,
            "content-type": "application/octet-stream",
          })
          .end(content);
        return;
      }
      const call = req.method === "POST" ? calls[url.pathname] : undefined;
      if (!call) throw httpError(404, "NotFound.Api");
      const body = raw.length ? JSON.parse(raw.toString()) : {};
      res
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify(call(body)));
    } catch (error) {
      const status = error.status ?? 500;
      res.writeHead(status, { "content-type": "application/json" }).end(
        JSON.stringify({
          code: error.code ?? "InternalError",
          message: error.message,
        }),
      );
    }
  };

  let certPath;
  let server;
  if (tls) {
    const key = path.join(dir, "key.pem");
    certPath = path.join(dir, "cert.pem");
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-keyout",
        key,
        "-out",
        certPath,
        "-days",
        "2",
        "-subj",
        "/CN=localhost",
        "-addext",
        "subjectAltName=DNS:localhost,IP:127.0.0.1",
      ],
      { stdio: "ignore" },
    );
    server = https.createServer(
      { key: readFileSync(key), cert: readFileSync(certPath) },
      handler,
    );
  } else server = http.createServer(handler);
  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  const actualPort = server.address().port;
  origin ??= `${tls ? "https" : "http"}://localhost:${actualPort}`;

  return {
    url: origin,
    port: actualPort,
    dir,
    certPath,
    driveId: DRIVE_ID,
    files,
    find: (name) => [...files.values()].find((f) => f.name === name),
    readCurrent: (fileId) =>
      readFileSync(blobPath(fileId, files.get(fileId).current)),
    close: async () => {
      await new Promise((resolve) => server.close(resolve));
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function httpError(status, code) {
  return Object.assign(new Error(code), { status, code });
}

function readTemplates() {
  const source = readFileSync(
    fileURLToPath(
      new URL("../utils/collabora/blank-templates.ts", import.meta.url),
    ),
    "utf8",
  );
  const pick = (kind) =>
    Buffer.from(new RegExp(`${kind}: "([^"]+)"`).exec(source)[1], "base64");
  return { docx: pick("docx"), xlsx: pick("xlsx"), pptx: pick("pptx") };
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const stand = await startDriveStandIn({
    port: Number(process.env.PORT ?? 4010),
    tls: true,
  });
  console.log(`Drive stand-in on ${stand.url} (files in ${stand.dir}).
Put these in the app's environment:
  PDS_DOMAIN_ID=stand-in
  PDS_API_KEY=trial-key
  PDS_ENDPOINT=${stand.url}
  PDS_API_KEY_OWNER_EMAILS=<the mailbox you sign in with>
  NODE_EXTRA_CA_CERTS=${stand.certPath}`);
  process.on("SIGINT", () => stand.close().then(() => process.exit(0)));
}
