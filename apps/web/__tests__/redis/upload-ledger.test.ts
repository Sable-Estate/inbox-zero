import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import { Redis } from "@upstash/redis";
import IORedis from "ioredis";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { createRedisHttpServer } from "@/scripts/local-dev/redis-http";
import {
  addCompletedUploadPart,
  deleteOwnedUploadLedgerEntry,
  getUploadLedgerEntry,
  markUploadUploaded,
  replaceUploadedWithReservation,
  reserveUploadSlot,
  saveUploadLedgerEntry,
  type UploadLedgerEntry,
} from "@/utils/mcp/upload-ledger";

const upstash = vi.hoisted(() => ({
  current: undefined as unknown as Redis,
}));

vi.mock("@/utils/redis", () => ({
  get redis() {
    return upstash.current;
  },
}));

describe.skipIf(!process.env.RUN_INTEGRATION_TESTS)(
  "upload ledger scripts against real Redis",
  { timeout: 30_000 },
  () => {
    let process: ChildProcess;
    let client: IORedis;
    let http: Awaited<ReturnType<typeof createRedisHttpServer>>;

    beforeAll(async () => {
      const port = await freePort();
      process = spawn("redis-server", [
        "--bind",
        "127.0.0.1",
        "--port",
        String(port),
        "--save",
        "",
        "--appendonly",
        "no",
      ]);
      client = new IORedis(port, "127.0.0.1", {
        lazyConnect: true,
        maxRetriesPerRequest: 0,
      });
      client.on("error", () => undefined);
      await vi.waitFor(async () => {
        if (client.status === "wait") await client.connect();
        expect(await client.ping()).toBe("PONG");
      });
      http = await createRedisHttpServer({
        redis: client,
        token: "test-token",
      });
      upstash.current = new Redis({ url: http.url, token: "test-token" });
    });

    beforeEach(async () => {
      await client.flushdb();
    });

    afterAll(async () => {
      await http?.close();
      if (client && client.status !== "end") await client.quit();
      if (process && process.exitCode === null) {
        const exited = new Promise<void>((resolve) =>
          process.once("exit", () => resolve()),
        );
        process.kill("SIGTERM");
        await exited;
      }
    });

    it("reserves only an empty key or the same token", async () => {
      expect(await reserveUploadSlot("reserve", "mine")).toBe(true);
      expect(await reserveUploadSlot("reserve", "other")).toBe(false);
      expect(await reserveUploadSlot("reserve", "mine")).toBe(true);
      expect(await getUploadLedgerEntry("reserve")).toEqual({
        status: "creating",
        token: "mine",
      });
    });

    it("saves over empty and own placeholders but not foreign or old ones", async () => {
      expect(await saveUploadLedgerEntry("empty", entry("up1"), "mine")).toBe(
        true,
      );
      await client.set("own", placeholder("mine"));
      await client.set("foreign", placeholder("other"));
      await client.set("old", placeholder());
      expect(await saveUploadLedgerEntry("own", entry("up1"), "mine")).toBe(
        true,
      );
      expect(await saveUploadLedgerEntry("foreign", entry("up1"), "mine")).toBe(
        false,
      );
      expect(await saveUploadLedgerEntry("old", entry("up1"), "mine")).toBe(
        false,
      );
    });

    it("keeps finished parts and status when the same upload saves again", async () => {
      await client.set(
        "own-upload",
        JSON.stringify({
          ...entry("up1"),
          completedParts: [1, 2],
          status: "uploaded",
        }),
      );
      expect(
        await saveUploadLedgerEntry("own-upload", entry("up1"), "mine"),
      ).toBe(true);
      expect(await getUploadLedgerEntry("own-upload")).toMatchObject({
        completedParts: [1, 2],
        status: "uploaded",
      });
      expect(
        await saveUploadLedgerEntry("own-upload", entry("up2"), "mine"),
      ).toBe(false);
    });

    it("replaces only the named stale upload and repeats its own reset", async () => {
      await client.set(
        "reset",
        JSON.stringify({ ...entry("stale"), status: "uploaded" }),
      );
      expect(
        await replaceUploadedWithReservation("reset", "other", "mine"),
      ).toBe(false);
      expect(
        await replaceUploadedWithReservation("reset", "stale", "mine"),
      ).toBe(true);
      expect(
        await replaceUploadedWithReservation("reset", "stale", "other"),
      ).toBe(false);
      expect(
        await replaceUploadedWithReservation("reset", "stale", "mine"),
      ).toBe(true);
    });

    it("deletes only owned placeholders and unfinished uploads", async () => {
      await client.set("delete-old", placeholder());
      await client.set("delete-placeholder", placeholder("mine"));
      await client.set(
        "delete-finished",
        JSON.stringify({ ...entry("up1"), status: "uploaded" }),
      );
      await deleteOwnedUploadLedgerEntry("delete-old", { token: "mine" });
      await deleteOwnedUploadLedgerEntry("delete-placeholder", {
        token: "other",
      });
      await deleteOwnedUploadLedgerEntry("delete-finished", {
        uploadId: "up1",
      });
      expect(
        await client.exists(
          "delete-old",
          "delete-placeholder",
          "delete-finished",
        ),
      ).toBe(3);
      await deleteOwnedUploadLedgerEntry("delete-placeholder", {
        token: "mine",
      });
      await client.set("delete-upload", JSON.stringify(entry("up1")));
      await deleteOwnedUploadLedgerEntry("delete-upload", { uploadId: "up1" });
      expect(await client.exists("delete-placeholder", "delete-upload")).toBe(
        0,
      );
    });

    it("allows only the own upload to add parts and finish", async () => {
      await client.set("parts", JSON.stringify(entry("up1")));
      expect(await addCompletedUploadPart("parts", 1, "other")).toBeNull();
      expect(await markUploadUploaded("parts", "other")).toBeNull();
      expect(await addCompletedUploadPart("parts", 1, "up1")).toMatchObject({
        completedParts: [1],
      });
      expect(await markUploadUploaded("parts", "up1")).toMatchObject({
        status: "uploaded",
      });
      expect(await addCompletedUploadPart("missing", 1, "up1")).toBeNull();
      expect(await markUploadUploaded("missing", "up1")).toBeNull();
    });

    it("reads an empty part list as an array after every write", async () => {
      await saveUploadLedgerEntry("empty-parts", entry("up1"));
      expect(await getUploadLedgerEntry("empty-parts")).toMatchObject({
        completedParts: [],
      });
      expect(await markUploadUploaded("empty-parts", "up1")).toMatchObject({
        completedParts: [],
      });
      expect(
        await addCompletedUploadPart("empty-parts", 1, "up1"),
      ).toMatchObject({
        completedParts: [1],
      });
    });
  },
);

function entry(uploadId: string): UploadLedgerEntry {
  return {
    fileId: "file-one",
    uploadId,
    size: 5,
    completedParts: [],
    status: "uploading",
  };
}

function placeholder(token?: string) {
  return JSON.stringify({ status: "creating", ...(token ? { token } : {}) });
}

async function freePort() {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No free port");
  const { port } = address;
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
  return port;
}
