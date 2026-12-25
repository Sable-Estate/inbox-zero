import { createHmac } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { redis } from "@/utils/redis";
import {
  PDS_MAX_FILE_BYTES,
  PDS_PART_BYTES,
  PdsKnownRefusal,
  createPdsShareLink,
  driveEmailFor,
  ensureUserSpace,
  getPdsConfig,
  getUserQuotaBytes,
  pdsCall,
  signPdsRequest,
  uploadToPds,
} from "@/utils/mcp/pds";

vi.mock("@/utils/redis", async () => {
  const { createMemoryRedis } = await import("@/utils/__mocks__/memory-redis");
  return { redis: createMemoryRedis() };
});

const env = {
  PDS_DOMAIN_ID: "gfm",
  PDS_ACCESS_KEY_ID: "kid",
  PDS_ACCESS_KEY_SECRET: "secret",
  PDS_DRIVE_ID: "d1",
  PDS_USER_ID: "u1",
};
const config = getPdsConfig(env)!;
const memory = redis as unknown as ReturnType<
  typeof import("@/utils/__mocks__/memory-redis").createMemoryRedis
>;

beforeEach(() => {
  memory.store.clear();
  memory.ttls.clear();
});

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), { status });
}

function partUploadUrl(partNumber: number, fresh = 0) {
  return `https://oss.example.com/put-${partNumber}${fresh ? `-fresh-${fresh}` : ""}`;
}

/** A made-up drive server: create, renew, and complete for a multi-part upload. */
function uploadServer({
  totalParts,
  expiredOnceParts = [],
}: {
  totalParts: number;
  /** These parts' first PUT (to the create-time url) is refused as expired. */
  expiredOnceParts?: number[];
} = {}) {
  const calls: string[] = [];
  const puts: number[] = [];
  const expiredAlready = new Set<number>();
  const renewCountByPart = new Map<number, number>();
  const fetchFn = vi.fn(async (url: string, init?: RequestInit) => {
    calls.push(url);
    if (url.endsWith("/v2/file/create"))
      return json({
        file_id: "f1",
        upload_id: "up1",
        part_info_list: Array.from({ length: totalParts }, (_, i) => ({
          part_number: i + 1,
          upload_url: partUploadUrl(i + 1),
        })),
      });
    if (url.endsWith("/v2/file/get_upload_url")) {
      const body = JSON.parse(String(init?.body));
      const partNumber = body.part_info_list[0].part_number as number;
      const fresh = (renewCountByPart.get(partNumber) ?? 0) + 1;
      renewCountByPart.set(partNumber, fresh);
      return json({
        part_info_list: [
          {
            part_number: partNumber,
            upload_url: partUploadUrl(partNumber, fresh),
          },
        ],
      });
    }
    if (url.startsWith("https://oss.example.com/put-")) {
      const [, partSegment] = url.match(/put-(\d+)/) ?? [];
      const partNumber = Number(partSegment);
      const isFresh = url.includes("-fresh-");
      if (
        expiredOnceParts.includes(partNumber) &&
        !isFresh &&
        !expiredAlready.has(partNumber)
      ) {
        expiredAlready.add(partNumber);
        return new Response("expired", { status: 403 });
      }
      puts.push(partNumber);
      return new Response(null, { status: 200 });
    }
    if (url.endsWith("/v2/file/complete"))
      return json({ name: "plan.pdf", size: totalParts * PDS_PART_BYTES });
    return json({});
  }) as unknown as typeof fetch;
  return { fetchFn, calls, puts };
}

describe("pds", () => {
  it("is off unless every required setting is present", () => {
    expect(getPdsConfig({ ...env, PDS_ACCESS_KEY_SECRET: "" })).toBeNull();
    expect(config.endpoint).toBe("https://gfm.api.aliyunpds.com");
    expect(config.parentFileId).toBe("root");
    expect(() => getPdsConfig({ ...env, PDS_ENDPOINT: "http://x" })).toThrow(
      "https",
    );
  });

  it("signs like the documented ROA scheme", () => {
    const md5 = "abc==";
    const date = "Wed, 02 Dec 2026 10:00:00 GMT";
    const expected = createHmac("sha1", "secret")
      .update(
        `POST\napplication/json\n${md5}\napplication/json; charset=UTF-8\n${date}\n/v2/file/create`,
      )
      .digest("base64");
    expect(
      signPdsRequest({
        config: { accessKeyId: "kid", accessKeySecret: "secret" },
        path: "/v2/file/create",
        bodyMd5: md5,
        date,
      }),
    ).toBe(`acs kid:${expected}`);
  });

  it("uploads a small file in one part and never leaks the secret", async () => {
    const { fetchFn, calls } = uploadServer({ totalParts: 1 });
    const result = await uploadToPds({
      config,
      name: "plan.pdf",
      content: Buffer.from("hello"),
      mimeType: "application/pdf",
      personKey: "user-1",
      fetchFn,
    });
    expect(result).toEqual({
      driveId: "d1",
      fileId: "f1",
      name: "plan.pdf",
      size: PDS_PART_BYTES,
    });
    expect(calls).toEqual([
      "https://gfm.api.aliyunpds.com/v2/file/create",
      "https://oss.example.com/put-1",
      "https://gfm.api.aliyunpds.com/v2/file/complete",
    ]);
    expect(JSON.stringify(vi.mocked(fetchFn).mock.calls)).not.toContain(
      "secret",
    );
  });

  it("refuses files over the drive limit before calling it", async () => {
    const fetchFn = vi.fn() as unknown as typeof fetch;
    await expect(
      uploadToPds({
        config,
        name: "big.bin",
        content: Buffer.alloc(PDS_MAX_FILE_BYTES + 1),
        mimeType: "application/octet-stream",
        personKey: "user-1",
        fetchFn,
      }),
    ).rejects.toThrow(`${PDS_MAX_FILE_BYTES / (1024 * 1024)} MB`);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("resumes a 12-part upload after a break at part 3, sending only parts 4-12", async () => {
    const content = Buffer.alloc(12 * PDS_PART_BYTES, 1);
    const upload = { totalParts: 12 };

    const first = uploadServer(upload);
    // Wraps the server's fetchFn so the connection drops once 3 parts are done.
    let putCount = 0;
    const breakingFetchFn = (async (url: string, init?: RequestInit) => {
      if (url.startsWith("https://oss.example.com/put-")) {
        putCount++;
        if (putCount > 3) throw new Error("network dropped");
      }
      return first.fetchFn(url, init);
    }) as unknown as typeof fetch;

    await expect(
      uploadToPds({
        config,
        name: "big.bin",
        content,
        mimeType: "application/octet-stream",
        personKey: "user-1",
        fetchFn: breakingFetchFn,
      }),
    ).rejects.toThrow("network dropped");
    expect(first.puts).toEqual([1, 2, 3]);

    const retry = uploadServer(upload);
    const result = await uploadToPds({
      config,
      name: "big.bin",
      content,
      mimeType: "application/octet-stream",
      personKey: "user-1",
      fetchFn: retry.fetchFn,
    });

    expect(retry.puts).toEqual([4, 5, 6, 7, 8, 9, 10, 11, 12]);
    expect(retry.calls).not.toContain(
      "https://gfm.api.aliyunpds.com/v2/file/create",
    );
    expect(result.fileId).toBe("f1");
  });

  it("renews a part's upload address once it has run out, then uploads it", async () => {
    const { fetchFn, calls, puts } = uploadServer({
      totalParts: 3,
      expiredOnceParts: [2],
    });
    const result = await uploadToPds({
      config,
      name: "big.bin",
      content: Buffer.alloc(3 * PDS_PART_BYTES, 1),
      mimeType: "application/octet-stream",
      personKey: "user-1",
      fetchFn,
    });
    expect(result.fileId).toBe("f1");
    expect(puts).toEqual([1, 2, 3]);
    expect(calls).toContain(
      "https://gfm.api.aliyunpds.com/v2/file/get_upload_url",
    );
  });

  it("saving the same file twice returns the one file, not a second copy", async () => {
    const content = Buffer.from("same content");
    const first = uploadServer({ totalParts: 1 });
    const firstResult = await uploadToPds({
      config,
      name: "a.pdf",
      content,
      mimeType: "application/pdf",
      personKey: "user-1",
      fetchFn: first.fetchFn,
    });

    const second = uploadServer({ totalParts: 1 });
    vi.mocked(second.fetchFn).mockImplementationOnce(async (_url: string) =>
      // /v2/file/get for the liveness check: the file is still there.
      json({ file_id: firstResult.fileId }),
    );
    const secondResult = await uploadToPds({
      config,
      name: "a.pdf",
      content,
      mimeType: "application/pdf",
      personKey: "user-1",
      fetchFn: second.fetchFn,
    });

    expect(secondResult.fileId).toBe(firstResult.fileId);
    expect(second.calls).not.toContain(
      "https://gfm.api.aliyunpds.com/v2/file/create",
    );
  });

  it("two files with the same name but different content each get saved", async () => {
    const a = uploadServer({ totalParts: 1 });
    const resultA = await uploadToPds({
      config,
      name: "a.pdf",
      content: Buffer.from("content A"),
      mimeType: "application/pdf",
      personKey: "user-1",
      fetchFn: a.fetchFn,
    });

    const b = uploadServer({ totalParts: 1 });
    vi.mocked(b.fetchFn).mockImplementation(
      async (url: string, _init?: RequestInit) => {
        if (url.endsWith("/v2/file/create"))
          return json({
            file_id: "f2",
            upload_id: "up2",
            part_info_list: [{ part_number: 1, upload_url: partUploadUrl(1) }],
          });
        if (url.startsWith("https://oss.example.com/put-"))
          return new Response(null, { status: 200 });
        if (url.endsWith("/v2/file/complete"))
          return json({ name: "a.pdf", size: 9 });
        return json({});
      },
    );
    const resultB = await uploadToPds({
      config,
      name: "a.pdf",
      content: Buffer.from("content B"),
      mimeType: "application/pdf",
      personKey: "user-1",
      fetchFn: b.fetchFn,
    });

    expect(resultA.fileId).toBe("f1");
    expect(resultB.fileId).toBe("f2");
    expect(resultA.fileId).not.toBe(resultB.fileId);
  });

  it("creates a share link that expires", async () => {
    const fetchFn = vi.fn(async () =>
      json({ share_id: "s123", share_pwd: "pw12" }),
    ) as unknown as typeof fetch;
    const link = await createPdsShareLink({
      config,
      fileId: "f1",
      expiresInDays: 7,
      password: "pw12",
      fetchFn,
      now: new Date("2026-12-03T00:00:00Z"),
    });
    expect(link.url).toBe("https://drive.gfmwy.com/s/s123");
    expect(link.expiresAt).toBe("2026-12-10T00:00:00.000Z");
    const sent = JSON.parse(
      String(
        (vi.mocked(fetchFn).mock.calls[0] as [string, RequestInit])[1].body,
      ),
    );
    expect(sent).toMatchObject({
      user_id: "u1",
      file_id_list: ["f1"],
      share_pwd: "pw12",
    });
  });

  it("signs in with the drive API key and finds the personal drive", async () => {
    const keyConfig = getPdsConfig({
      PDS_DOMAIN_ID: "gfm",
      PDS_API_KEY: "uk-test",
    })!;
    expect(keyConfig).not.toBeNull();
    const fetchFn = vi.fn(async (url: string) =>
      String(url).endsWith("/v2/drive/list_my_drives")
        ? json({ items: [{ drive_id: "pd1", drive_type: "normal" }] })
        : json({ share_id: "s9" }),
    ) as unknown as typeof fetch;
    const link = await createPdsShareLink({
      config: keyConfig,
      fileId: "f1",
      expiresInDays: 7,
      fetchFn,
    });
    expect(link.url).toBe("https://drive.gfmwy.com/s/s9");
    const calls = vi.mocked(fetchFn).mock.calls as unknown as [
      string,
      RequestInit,
    ][];
    expect((calls[0][1].headers as Record<string, string>).Authorization).toBe(
      "Bearer uk-test",
    );
    const sent = JSON.parse(String(calls[1][1].body));
    expect(sent.drive_id).toBe("pd1");
    expect(sent.user_id).toBeUndefined();
  });

  it("reports a refused call without the full response", async () => {
    const fetchFn = vi.fn(async () =>
      json({ message: "x".repeat(1000) }, 403),
    ) as unknown as typeof fetch;
    await expect(
      createPdsShareLink({ config, fileId: "f", expiresInDays: 1, fetchFn }),
    ).rejects.toThrow(/403/);
  });
});

describe("pdsCall retries", () => {
  const sleepFn = vi.fn(async () => undefined);

  beforeEach(() => {
    sleepFn.mockClear();
  });

  it("waits as Retry-After says on 429, then succeeds", async () => {
    let calls = 0;
    const fetchFn = vi.fn(async () => {
      calls++;
      if (calls === 1)
        return new Response("", {
          status: 429,
          headers: { "Retry-After": "2" },
        });
      return json({ ok: true });
    }) as unknown as typeof fetch;
    const result = await pdsCall(config, "/v2/file/list", {}, fetchFn, {
      sleepFn,
    });
    expect(result).toEqual({ ok: true });
    expect(sleepFn).toHaveBeenCalledWith(2000);
    expect(calls).toBe(2);
  });

  it("backs off 1s/2s/4s on repeated 5xx, then gives up after 3 retries", async () => {
    const fetchFn = vi.fn(
      async () => new Response("server error", { status: 503 }),
    ) as unknown as typeof fetch;
    await expect(
      pdsCall(config, "/v2/file/list", {}, fetchFn, { sleepFn }),
    ).rejects.toThrow(/503/);
    expect(fetchFn).toHaveBeenCalledTimes(4); // first try + 3 retries
    expect(sleepFn.mock.calls.map((c) => c[0])).toEqual([1000, 2000, 4000]);
  });

  it("never retries a call marked retryable: false", async () => {
    const fetchFn = vi.fn(
      async () => new Response("", { status: 503 }),
    ) as unknown as typeof fetch;
    await expect(
      pdsCall(config, "/v2/file/create", {}, fetchFn, {
        retryable: false,
        sleepFn,
      }),
    ).rejects.toThrow(/503/);
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("throws a PdsKnownRefusal for a recognized error code instead of retrying", async () => {
    const fetchFn = vi.fn(async () =>
      json({ code: "AlreadyExist", message: "name taken" }, 409),
    ) as unknown as typeof fetch;
    await expect(
      pdsCall(config, "/v2/file/move", {}, fetchFn, { sleepFn }),
    ).rejects.toThrow(PdsKnownRefusal);
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });
});

import {
  canUseSharedDriveKey,
  getShareExpiry,
} from "@/utils/mcp/save-to-drive";

describe("getShareExpiry", () => {
  it("defaults to 7 days and caps at 30", () => {
    expect(getShareExpiry(undefined, {})).toBe(7);
    expect(getShareExpiry(90, {})).toBe(30);
    expect(getShareExpiry(14, {})).toBe(14);
  });
  it("follows the server settings and never lets the default pass the cap", () => {
    const env = { PDS_SHARE_DEFAULT_DAYS: "30", PDS_SHARE_MAX_DAYS: "14" };
    expect(getShareExpiry(undefined, env)).toBe(14);
    expect(getShareExpiry(60, env)).toBe(14);
    expect(getShareExpiry(undefined, { PDS_SHARE_DEFAULT_DAYS: "abc" })).toBe(
      7,
    );
  });
});

describe("canUseSharedDriveKey", () => {
  const env = { PDS_API_KEY_OWNER_EMAILS: "Sam@gashley.com, code@kinbow.com" };
  it("allows only the listed mailboxes", () => {
    expect(canUseSharedDriveKey("sam@gashley.com", env)).toBe(true);
    expect(canUseSharedDriveKey("someone@gashley.com", env)).toBe(false);
  });
  it("denies everyone when nothing is listed", () => {
    expect(canUseSharedDriveKey("sam@gashley.com", {})).toBe(false);
    expect(canUseSharedDriveKey(undefined, env)).toBe(false);
  });
});

describe("personal spaces", () => {
  const adminEnv = {
    PDS_DOMAIN_ID: "gfm",
    PDS_ACCESS_KEY_ID: "kid",
    PDS_ACCESS_KEY_SECRET: "secret",
  };
  const adminConfig = getPdsConfig(adminEnv)!;

  it("uses 5 GB by default and honours the setting", () => {
    expect(getUserQuotaBytes({})).toBe(5 * 1024 ** 3);
    expect(getUserQuotaBytes({ PDS_USER_QUOTA_GB: "10" })).toBe(10 * 1024 ** 3);
    expect(getUserQuotaBytes({ PDS_USER_QUOTA_GB: "abc" })).toBe(5 * 1024 ** 3);
  });

  it("maps a mailbox to its drive email through aliases", () => {
    const env = { PDS_EMAIL_ALIASES: "Sam@gashley.com=samarth@kinbow.com" };
    expect(driveEmailFor("sam@gashley.com", env)).toBe("samarth@kinbow.com");
    expect(driveEmailFor("Kristen@gashley.com", env)).toBe(
      "kristen@gashley.com",
    );
  });

  it("creates a 5 GB personal space for the matching person only", async () => {
    const calls: { url: string; body: Record<string, unknown> }[] = [];
    const fetchFn = vi.fn(async (url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      calls.push({ url, body });
      if (url.endsWith("/v2/user/search"))
        return json({
          items: [
            { user_id: "other", email: "kgaskins@gashley.com.au" },
            {
              user_id: "u9",
              email: "kgaskins@gashley.com",
              nick_name: "Kristen",
            },
          ],
        });
      if (url.endsWith("/v2/drive/list")) return json({ items: [] });
      return json({ drive_id: "d9" });
    }) as unknown as typeof fetch;
    const space = await ensureUserSpace({
      config: adminConfig,
      email: "KGaskins@gashley.com",
      fetchFn,
      env: {},
      canMatchByAddress: async () => true,
    });
    expect(space).toEqual({ userId: "u9", driveId: "d9", created: true });
    const create = calls.find((c) => c.url.endsWith("/v2/drive/create"))!;
    expect(create.body).toMatchObject({
      owner: "u9",
      owner_type: "user",
      total_size: 5 * 1024 ** 3,
    });
    expect(
      calls.find((c) => c.url.endsWith("/v2/drive/list"))!.body,
    ).toMatchObject({ owner: "u9", owner_type: "user" });
  });

  it("reuses an existing space and never changes its quota", async () => {
    const fetchFn = vi.fn(async (url: string) =>
      url.endsWith("/v2/user/search")
        ? json({ items: [{ user_id: "u1", email: "a@gashley.com" }] })
        : json({ items: [{ drive_id: "d1" }] }),
    ) as unknown as typeof fetch;
    const space = await ensureUserSpace({
      config: adminConfig,
      email: "a@gashley.com",
      fetchFn,
      env: {},
      canMatchByAddress: async () => true,
    });
    expect(space).toEqual({ userId: "u1", driveId: "d1", created: false });
    expect(vi.mocked(fetchFn)).toHaveBeenCalledTimes(2);
  });

  it("stops when the person has no drive account", async () => {
    const fetchFn = vi.fn(async () =>
      json({ items: [] }),
    ) as unknown as typeof fetch;
    await expect(
      ensureUserSpace({
        config: adminConfig,
        email: "nobody@gashley.com",
        fetchFn,
        env: {},
        canMatchByAddress: async () => true,
      }),
    ).rejects.toThrow("No Raven Drive account");
  });

  it("looks up by the stored drive id only, even after the address changes", async () => {
    const calls: string[] = [];
    const fetchFn = vi.fn(async (url: string) => {
      calls.push(url);
      return json({ items: [{ drive_id: "d1" }] });
    }) as unknown as typeof fetch;
    const canMatchByAddress = vi.fn(async (_pdsUserId: string) => true);
    const space = await ensureUserSpace({
      config: adminConfig,
      email: "renamed@gashley.com",
      storedUserId: "u1",
      canMatchByAddress,
      fetchFn,
      env: {},
    });
    expect(space).toEqual({ userId: "u1", driveId: "d1", created: false });
    expect(calls.some((url) => url.endsWith("/v2/user/search"))).toBe(false);
    expect(canMatchByAddress).not.toHaveBeenCalled();
  });

  it("does not take a colleague's drive when the address is not verified", async () => {
    const fetchFn = vi.fn(async () =>
      json({ items: [{ user_id: "u1", email: "boss@gashley.com" }] }),
    ) as unknown as typeof fetch;
    await expect(
      ensureUserSpace({
        config: adminConfig,
        email: "boss@gashley.com",
        canMatchByAddress: async () => false,
        fetchFn,
        env: {},
      }),
    ).rejects.toThrow("Ask an admin to add this person");
    expect(vi.mocked(fetchFn)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(fetchFn).mock.calls[0][0]).toContain("/v2/user/search");
  });
});
