import {
  createHash,
  createHmac,
  createSign,
  generateKeyPairSync,
} from "node:crypto";
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import { createMemoryRedis } from "@/utils/__mocks__/memory-redis";
import { createWopiToken, wopiFileRef } from "@/utils/collabora/token";
import { GET as checkFileInfo, POST as lockCall } from "./[fileId]/route";
import { GET as getFile, POST as putFile } from "./[fileId]/contents/route";

const h = vi.hoisted(() => ({
  collabora: true,
  proofKey: null as null | {
    current: { modulus: string; exponent: string };
  },
  resolveDriveSpace: vi.fn(),
  assertEnabled: vi.fn(),
  memory: null as unknown,
  pdsCalls: [] as { url: string; body?: Record<string, unknown> }[],
  updatedAt: "2026-12-27T10:00:00.000Z",
  refreshes: 0,
  stealLock: false,
  allowUnsigned: true,
  contentHash: undefined as string | undefined,
  fileSize: 11,
  changeAfterUpload: false,
  uploaded: false,
  proofKeyAfterRefresh: null as null | {
    current: { modulus: string; exponent: string };
  },
}));

vi.mock("@/utils/prisma");
vi.mock("@/utils/redis", () => ({
  get redis() {
    return h.memory;
  },
}));
vi.mock("@/utils/collabora/config", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/utils/collabora/config")>()),
  getCollaboraConfig: () =>
    h.collabora
      ? {
          publicUrl: "https://editor.example.test",
          internalUrl: "https://editor.example.test",
          ...(h.allowUnsigned ? { allowUnsignedCalls: true } : {}),
        }
      : null,
}));
vi.mock("@/utils/collabora/discovery", () => ({
  getCollaboraDiscovery: async () => ({
    actionUrl: () => null,
    proofKey: h.proofKey,
  }),
  refreshCollaboraDiscovery: async () => {
    h.refreshes++;
    return {
      actionUrl: () => null,
      proofKey: h.proofKeyAfterRefresh ?? h.proofKey,
    };
  },
}));

vi.mock("@/utils/mcp/drive-folders", () => ({
  resolveDriveSpace: h.resolveDriveSpace,
}));
vi.mock("@/utils/mcp/drive-access", () => ({
  assertRavenDriveEnabled: h.assertEnabled,
}));

const ids = { driveId: "drive-1", fileId: "file-1" };
const ref = wopiFileRef(ids.driveId, ids.fileId);
const claims = {
  userId: "user-1",
  sessionId: "session-1",
  emailAccountId: "acct-1",
  ...ids,
  write: true,
};

function driveFetch() {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith("https://upload.example.test")) {
      h.pdsCalls.push({ url: "PUT part" });
      if (h.changeAfterUpload) h.uploaded = true;
      if (h.stealLock)
        (h.memory as { store: Map<string, string> }).store.set(
          `wopi-lock:${wopiFileRef("drive-1", "file-1")}`,
          "lock-b",
        );
      return new Response("");
    }
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    h.pdsCalls.push({ url: new URL(url).pathname, body });
    if (url.endsWith("/v2/file/get"))
      return Response.json({
        file_id: "file-1",
        name: "plan.docx",
        type: "file",
        size: h.fileSize,
        content_type: "application/x-docx",
        updated_at:
          h.uploaded && h.changeAfterUpload
            ? "2026-12-27T09:30:00.000Z"
            : h.updatedAt,
        content_hash: h.contentHash,
        parent_file_id: "p",
      });
    if (url.endsWith("/v2/file/get_download_url"))
      return Response.json({ url: "https://download.example.test/f" });
    if (url === "https://download.example.test/f")
      return new Response("hello world");
    if (url.endsWith("/v2/file/create"))
      return Response.json({
        file_id: "file-1",
        upload_id: "u1",
        part_info_list: [
          { part_number: 1, upload_url: "https://upload.example.test/1" },
        ],
      });
    return Response.json({ name: "plan.docx", size: 5 });
  });
}

function req(
  path: string,
  {
    token = createWopiToken(claims),
    method = "GET",
    headers = {},
    body,
  }: {
    token?: string | null;
    method?: string;
    headers?: Record<string, string>;
    body?: BodyInit;
  } = {},
) {
  const url = `http://localhost:3000/api/wopi/files/${path}${token ? `?access_token=${token}` : ""}`;
  return new NextRequest(url, { method, headers, body });
}

const ctx = (id = ref) => ({ params: Promise.resolve({ fileId: id }) });

beforeEach(() => {
  h.collabora = true;
  h.proofKey = null;
  h.proofKeyAfterRefresh = null;
  h.refreshes = 0;
  h.stealLock = false;
  h.allowUnsigned = true;
  h.contentHash = undefined;
  h.fileSize = 11;
  h.changeAfterUpload = false;
  h.uploaded = false;
  h.pdsCalls = [];
  h.updatedAt = "2026-12-27T10:00:00.000Z";
  h.memory = createMemoryRedis();
  h.assertEnabled.mockReset().mockResolvedValue(undefined);
  h.resolveDriveSpace.mockReset().mockImplementation(async () => ({
    driveId: "drive-1",
    driveConfig: {
      domainId: "d",
      apiKey: "k",
      parentFileId: "root",
      endpoint: "https://drive.example.test",
      shareBaseUrl: "https://s/",
    },
    fetchFn: driveFetch(),
    emailAccount: { id: "acct-1", email: "a@example.test" },
    spaceKind: "own",
  }));
  prisma.session.count.mockResolvedValue(1);
});

describe("CheckFileInfo and GetFile", () => {
  it("answers with the file facts", async () => {
    const res = await checkFileInfo(req(ref), ctx());
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      BaseFileName: "plan.docx",
      Size: 11,
      UserCanWrite: true,
      SupportsLocks: true,
      LastModifiedTime: h.updatedAt,
    });
  });

  it("keeps the editor's welcome window from opening", async () => {
    const res = await checkFileInfo(req(ref), ctx());
    expect(await res.json()).toMatchObject({
      UserExtraInfo: { is_guest: true },
    });
  });

  it("sends the content", async () => {
    const res = await getFile(req(`${ref}/contents`), ctx());
    expect(await res.text()).toBe("hello world");
  });

  it("is not there without COLLABORA_URL", async () => {
    h.collabora = false;
    expect((await checkFileInfo(req(ref), ctx())).status).toBe(404);
    expect((await getFile(req(`${ref}/contents`), ctx())).status).toBe(404);
    expect(
      (
        await putFile(
          req(`${ref}/contents`, { method: "POST", body: "x" }),
          ctx(),
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await lockCall(
          req(ref, {
            method: "POST",
            headers: { "x-wopi-override": "LOCK", "x-wopi-lock": "a" },
          }),
          ctx(),
        )
      ).status,
    ).toBe(404);
    expect((await lockCall(req(ref, { method: "POST" }), ctx())).status).toBe(
      404,
    );
  });
});

describe("the access token", () => {
  it("refuses a token for another file", async () => {
    const other = createWopiToken({ ...claims, fileId: "file-2" });
    expect(
      (await checkFileInfo(req(ref, { token: other }), ctx())).status,
    ).toBe(401);
  });

  it("refuses a missing, expired or changed token", async () => {
    expect((await checkFileInfo(req(ref, { token: null }), ctx())).status).toBe(
      401,
    );
    const old = createWopiToken(claims, { now: Date.now() - 11 * 3_600_000 });
    expect((await checkFileInfo(req(ref, { token: old }), ctx())).status).toBe(
      401,
    );
    const [payload, mac] = createWopiToken(claims).split(".");
    const changed = Buffer.from(
      JSON.stringify({
        ...JSON.parse(Buffer.from(payload, "base64url").toString()),
        u: "user-2",
      }),
    ).toString("base64url");
    expect(
      (await checkFileInfo(req(ref, { token: `${changed}.${mac}` }), ctx()))
        .status,
    ).toBe(401);
  });

  it("refuses a token made for another purpose", async () => {
    const payload = Buffer.from(
      JSON.stringify({
        p: "login",
        i: "session-1",
        u: "user-1",
        a: "acct-1",
        d: "drive-1",
        f: "file-1",
        w: 1,
        exp: Date.now() + 1e6,
      }),
    ).toString("base64url");
    const mac = createHmac("sha256", process.env.EMAIL_ENCRYPT_SECRET!)
      .update(`login.${payload}`)
      .digest("base64url");
    expect(
      (await checkFileInfo(req(ref, { token: `${payload}.${mac}` }), ctx()))
        .status,
    ).toBe(401);
  });

  it("refuses a token for a person who has no access to that file", async () => {
    h.resolveDriveSpace.mockRejectedValue(new Error("not your space"));
    const stranger = createWopiToken({
      ...claims,
      userId: "user-9",
      emailAccountId: "acct-9",
    });
    expect(
      (await checkFileInfo(req(ref, { token: stranger }), ctx())).status,
    ).toBe(401);
  });

  it("stops working when the person is signed out everywhere", async () => {
    prisma.session.count.mockResolvedValue(0);
    expect((await checkFileInfo(req(ref), ctx())).status).toBe(401);
  });

  it("belongs to the sign-in it was made in, not to the person's other sign-ins", async () => {
    await checkFileInfo(req(ref), ctx());
    expect(prisma.session.count).toHaveBeenCalledWith({
      where: expect.objectContaining({ id: "session-1", userId: "user-1" }),
    });
  });

  it("answers 503, not 401, when the drive is only busy", async () => {
    h.resolveDriveSpace.mockRejectedValue(
      Object.assign(new Error("slow"), { status: 503 }),
    );
    expect((await checkFileInfo(req(ref), ctx())).status).toBe(503);
  });

  it("stops working when the person is unlinked from the drive", async () => {
    h.assertEnabled.mockRejectedValue(
      new Error("Raven Drive is not available"),
    );
    expect((await checkFileInfo(req(ref), ctx())).status).toBe(401);
  });
});

describe("saving", () => {
  const put = (
    extra: Record<string, string> = {},
    body: BodyInit = "hello",
    token?: string,
  ) =>
    putFile(
      req(`${ref}/contents`, {
        method: "POST",
        token,
        headers: { "content-length": "5", "x-wopi-lock": "lock-a", ...extra },
        body,
      }),
      ctx(),
    );

  beforeEach(async () => {
    await lockCall(
      req(ref, {
        method: "POST",
        headers: { "x-wopi-override": "LOCK", "x-wopi-lock": "lock-a" },
      }),
      ctx(),
    );
    h.pdsCalls = [];
  });

  it("writes a new version of the same file", async () => {
    const res = await put({ "x-cool-wopi-timestamp": h.updatedAt });
    expect(res.status).toBe(200);
    expect(await res.json()).toHaveProperty("LastModifiedTime");
    expect(
      h.pdsCalls.find((c) => c.url === "/v2/file/create")?.body,
    ).toMatchObject({ file_id: "file-1" });
    expect(h.pdsCalls.some((c) => c.url === "/v2/file/complete")).toBe(true);
  });

  it("lets a reader read but not save or lock", async () => {
    const reader = createWopiToken({ ...claims, write: false });
    expect(
      (await checkFileInfo(req(ref, { token: reader }), ctx())).status,
    ).toBe(200);
    const res = await put({}, "hello", reader);
    expect(res.status).toBe(403);
    const lock = await lockCall(
      req(ref, {
        token: reader,
        method: "POST",
        headers: { "x-wopi-override": "LOCK", "x-wopi-lock": "z" },
      }),
      ctx(),
    );
    expect(lock.status).toBe(403);
    expect(h.pdsCalls.some((c) => c.url === "/v2/file/create")).toBe(false);
  });

  it("refuses a removed team member the moment they are removed", async () => {
    h.resolveDriveSpace.mockRejectedValue(
      new Error("That space is not one of your team spaces."),
    );
    const res = await put();
    expect(res.status).toBe(401);
    expect(h.pdsCalls).toHaveLength(0);
  });

  it("writes nothing for a cut-off body", async () => {
    const res = await putFile(
      req(`${ref}/contents`, {
        method: "POST",
        headers: { "content-length": "100", "x-wopi-lock": "lock-a" },
        body: "short",
      }),
      ctx(),
    );
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(h.pdsCalls.some((c) => c.url === "/v2/file/complete")).toBe(false);
  });

  it("writes nothing when the lock is lost before the save is completed", async () => {
    h.stealLock = true;
    const res = await put();
    expect(res.status).toBe(409);
    expect(res.headers.get("x-wopi-lock")).toBe("lock-b");
    expect(h.pdsCalls.some((c) => c.url === "/v2/file/complete")).toBe(false);
  });

  it("writes nothing for an empty body", async () => {
    const res = await putFile(
      req(`${ref}/contents`, {
        method: "POST",
        headers: { "content-length": "0", "x-wopi-lock": "lock-a" },
        body: "",
      }),
      ctx(),
    );
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(h.pdsCalls.some((c) => c.url === "/v2/file/create")).toBe(false);
  });

  it("answers 409 with 1010 when the file changed outside the editor", async () => {
    const res = await put({
      "x-cool-wopi-timestamp": "2026-12-27T09:00:00.000Z",
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ COOLStatusCode: 1010 });
    expect(h.pdsCalls.some((c) => c.url === "/v2/file/create")).toBe(false);
    const old = await put({
      "x-lool-wopi-timestamp": "2026-12-27T09:00:00.000Z",
    });
    expect(old.status).toBe(409);
  });

  it("answers 409 with 1010 and writes nothing when the file changed during the upload", async () => {
    h.changeAfterUpload = true;
    const res = await put({ "x-cool-wopi-timestamp": h.updatedAt });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ COOLStatusCode: 1010 });
    expect(h.pdsCalls.some((c) => c.url === "/v2/file/complete")).toBe(false);
  });

  it("answers 200 with the present time when a repeated save carries what is stored", async () => {
    h.contentHash = createHash("sha1").update("hello").digest("hex");
    const res = await put({
      "x-cool-wopi-timestamp": "2026-12-27T09:00:00.000Z",
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ LastModifiedTime: h.updatedAt });
    expect(h.pdsCalls.some((c) => c.url === "/v2/file/create")).toBe(false);
  });

  it("answers 200 for a repeated save after a lost answer when the drive gives no SHA-1", async () => {
    h.fileSize = 5;
    const first = await put({ "x-cool-wopi-timestamp": h.updatedAt });
    expect(first.status).toBe(200);
    h.pdsCalls.length = 0;
    const again = await put({
      "x-cool-wopi-timestamp": "2026-12-27T09:00:00.000Z",
    });
    expect(again.status).toBe(200);
    expect(h.pdsCalls.some((c) => c.url === "/v2/file/create")).toBe(false);
  });

  it("refuses to save under somebody else's lock", async () => {
    const res = await put({ "x-wopi-lock": "lock-b" });
    expect(res.status).toBe(409);
    expect(res.headers.get("x-wopi-lock")).toBe("lock-a");
  });
});

describe("locks", () => {
  const call = (
    op: string,
    lock: string,
    extra: Record<string, string> = {},
    token?: string,
  ) =>
    lockCall(
      req(ref, {
        token,
        method: "POST",
        headers: { "x-wopi-override": op, "x-wopi-lock": lock, ...extra },
      }),
      ctx(),
    );

  it("shares one lock between two people on one file", async () => {
    const second = createWopiToken({
      ...claims,
      userId: "user-2",
      emailAccountId: "acct-2",
    });
    expect((await call("LOCK", "lock-a")).status).toBe(200);
    const clash = await call("LOCK", "lock-b", {}, second);
    expect(clash.status).toBe(409);
    expect(clash.headers.get("x-wopi-lock")).toBe("lock-a");
    expect((await call("LOCK", "lock-a", {}, second)).status).toBe(200);
    const got = await call("GET_LOCK", "");
    expect(got.headers.get("x-wopi-lock")).toBe("lock-a");
    expect((await call("REFRESH_LOCK", "lock-a")).status).toBe(200);
    expect((await call("UNLOCK", "lock-b")).status).toBe(409);
    expect((await call("UNLOCK", "lock-a", {}, second)).status).toBe(200);
    expect((await call("GET_LOCK", "")).headers.get("x-wopi-lock")).toBe("");
  });

  it("gives both sessions the same file id", () => {
    expect(wopiFileRef("drive-1", "file-1")).toBe(ref);
  });
});

describe("the editor's proof signature", () => {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
  });
  const jwk = publicKey.export({ format: "jwk" });
  const published = {
    current: {
      modulus: Buffer.from(jwk.n!, "base64url").toString("base64"),
      exponent: Buffer.from(jwk.e!, "base64url").toString("base64"),
    },
  };

  function signed(token: string, key = privateKey) {
    const url = `http://localhost:3000/api/wopi/files/${ref}?access_token=${token}`;
    const ticks =
      BigInt(Date.now()) * BigInt(10_000) + BigInt("621355968000000000");
    const t = Buffer.from(token);
    const u = Buffer.from(url.toUpperCase());
    const a = Buffer.alloc(4);
    a.writeUInt32BE(t.length);
    const b = Buffer.alloc(4);
    b.writeUInt32BE(u.length);
    const cLength = Buffer.alloc(4);
    cLength.writeUInt32BE(8);
    const c = Buffer.alloc(8);
    c.writeBigUInt64BE(ticks);
    const s = createSign("RSA-SHA256");
    s.update(Buffer.concat([a, t, b, u, cLength, c]));
    return {
      "x-wopi-proof": s.sign(key).toString("base64"),
      "x-wopi-timestamp": ticks.toString(),
    };
  }

  it("refuses unsigned or wrongly signed calls when a key is published", async () => {
    h.proofKey = published;
    const token = createWopiToken(claims);
    expect((await checkFileInfo(req(ref, { token }), ctx())).status).toBe(401);
    const other = generateKeyPairSync("rsa", {
      modulusLength: 2048,
    }).privateKey;
    expect(
      (
        await checkFileInfo(
          req(ref, { token, headers: signed(token, other) }),
          ctx(),
        )
      ).status,
    ).toBe(401);
    expect(
      (await checkFileInfo(req(ref, { token, headers: signed(token) }), ctx()))
        .status,
    ).toBe(200);
  });

  it("asks the editor again for its key before refusing, in case the key changed", async () => {
    const stale = generateKeyPairSync("rsa", {
      modulusLength: 2048,
    }).publicKey.export({ format: "jwk" });
    h.proofKey = {
      current: {
        modulus: Buffer.from(stale.n!, "base64url").toString("base64"),
        exponent: Buffer.from(stale.e!, "base64url").toString("base64"),
      },
    };
    h.proofKeyAfterRefresh = published;
    const token = createWopiToken(claims);
    const res = await checkFileInfo(
      req(ref, { token, headers: signed(token) }),
      ctx(),
    );
    expect(res.status).toBe(200);
    expect(h.refreshes).toBe(1);
  });

  it("refuses every call when the editor publishes no key", async () => {
    h.allowUnsigned = false;
    expect((await checkFileInfo(req(ref), ctx())).status).toBe(401);
    expect((await getFile(req(`${ref}/contents`), ctx())).status).toBe(401);
  });

  it("lets calls through without a key only when the trial setting allows it", async () => {
    h.allowUnsigned = true;
    expect((await checkFileInfo(req(ref), ctx())).status).toBe(200);
  });
});
