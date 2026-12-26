import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { FakeSavedWorkflowsEngine } from "@/__tests__/helpers/engine-fake-saved-workflows";

vi.mock("@/env", async (importActual) => {
  const actual = await importActual<typeof import("@/env")>();
  return {
    env: {
      ...actual.env,
      ENGINE_URL: "https://engine.example.test",
      ENGINE_SERVICE_KEY: "made-up-service-key",
      ENGINE_CLAIM_KEY: "made-up-claim-key-of-32-characters!!",
    },
  };
});
vi.mock("@/utils/prisma");
vi.mock("@/utils/redis", async () => {
  const { createMemoryRedis } = await import("@/utils/__mocks__/memory-redis");
  const memoryRedis = createMemoryRedis();
  const sharedEval = memoryRedis.eval;
  // The shared double knows no lock script: this one frees a lock its owner holds.
  memoryRedis.eval = async (script, keys, args) => {
    if (!script.includes('redis.call("DEL"'))
      return sharedEval(script, keys, args);
    if (memoryRedis.store.get(keys[0]) !== args[0]) return 0;
    memoryRedis.store.delete(keys[0]);
    return 1;
  };
  return { redis: memoryRedis };
});
vi.mock("@/utils/mcp/account-selection", () => ({
  resolveMcpEmailAccount: vi.fn(async () => ({
    id: "ea1",
    email: "anna@example.test",
    provider: "google",
  })),
}));
vi.mock("@/utils/mcp/email-tools", () => ({ mcpAccountSelectorShape: {} }));
vi.mock("@/utils/mcp/drive-link", () => ({
  assertDriveLinkActive: vi.fn(async () => undefined),
  checkDriveAccountMatch: vi.fn(async () => ({ ok: true })),
}));

import { createEngineClaim } from "@/utils/engine/claim";
import prisma from "@/utils/__mocks__/prisma";
import { redis } from "@/utils/redis";
import {
  copyWorkflowToDrive,
  hasWorkflowCopy,
  trashWorkflowCopy,
} from "@/utils/workflows/drive-copy";

type Item = {
  file_id: string;
  name: string;
  type: "file" | "folder";
  parent: string;
  trashed: boolean;
  content?: string;
};

const memory = redis as unknown as ReturnType<
  typeof import("@/utils/__mocks__/memory-redis").createMemoryRedis
>;

const lines: string[] = [];
const logger = {
  info: (message: string, fields?: unknown) =>
    lines.push(JSON.stringify([message, fields])),
  warn: (message: string, fields?: unknown) =>
    lines.push(JSON.stringify([message, fields])),
  error: (message: string, fields?: unknown) =>
    lines.push(JSON.stringify([message, fields])),
  trace: (message: string, fields?: unknown) =>
    lines.push(JSON.stringify([message, fields])),
  with: () => logger,
} as never;

let engine: FakeSavedWorkflowsEngine;
let drive: FakeDrive;
const noSleep = () => new Promise<void>((resolve) => setTimeout(resolve, 1));

const find = { id: "a", do: "find", instruction: "Find the invoice." };
const reply = {
  id: "b",
  do: "send",
  instruction: "Thank them.",
  to: ["client@example.test"],
};

beforeEach(() => {
  lines.length = 0;
  memory.store.clear();
  engine = new FakeSavedWorkflowsEngine();
  engine.makePersonKnown("p1");
  vi.stubGlobal("fetch", engine.fetch);
  prisma.enginePerson.findFirst.mockResolvedValue({
    id: "p1",
    orgId: "o1",
  } as never);
  prisma.user.findUnique.mockResolvedValue({
    pdsUserId: "u9",
    ravenDriveEnabled: true,
  } as never);
  vi.stubEnv("PDS_DOMAIN_ID", "gfm");
  vi.stubEnv("PDS_ACCESS_KEY_ID", "kid");
  vi.stubEnv("PDS_ACCESS_KEY_SECRET", "secret");
  vi.stubEnv("PDS_API_KEY", "");
  vi.stubEnv("PDS_API_KEY_OWNER_EMAILS", "");
  drive = new FakeDrive();
});

async function makeWorkflow(name = "Invoices", steps: unknown[] = [find]) {
  const response = await engine.fetch(
    "https://engine.example.test/v1/workflows",
    {
      method: "POST",
      headers: headers(),
      body: JSON.stringify(workflowBody(name, steps, `r-${Math.random()}`)),
    },
  );
  return ((await response.json()) as { id: string }).id;
}

async function change(id: string, name: string, steps: unknown[] = [find]) {
  const from = engine.latest(id)!.version;
  await engine.fetch(`https://engine.example.test/v1/workflows/${id}`, {
    method: "POST",
    headers: headers(),
    body: JSON.stringify({
      ...workflowBody(name, steps, `r-${Math.random()}`),
      from,
    }),
  });
}

function headers() {
  return {
    authorization: `Bearer ${engine.serviceKey}`,
    "x-user-claim": claimFor("p1"),
  };
}

function claimFor(personId: string) {
  return createEngineClaim({
    subject: { personId, orgId: "o1" },
    key: engine.claimKey,
  });
}

function workflowBody(name: string, steps: unknown[], requestId: string) {
  return {
    name,
    kind: "workflow",
    trigger: { type: "hand" },
    steps,
    app: "Test AI app",
    request_id: requestId,
  };
}

function run(id: string, extra: Record<string, unknown> = {}) {
  return copyWorkflowToDrive({
    userId: "u1",
    emailAccountId: "ea1",
    workflowId: id,
    fetchFn: drive.fetchFn,
    sleepFn: noSleep,
    logger,
    ...extra,
  });
}

function code(id: string) {
  return createHash("sha256").update(id).digest("hex").slice(0, 12);
}

function files() {
  return drive.liveFiles().map((f) => f.name);
}

describe("copy of a workflow in Raven Drive", () => {
  it("makes the folder and the first copy, with the readable content", async () => {
    const id = await makeWorkflow("Invoices", [find, reply]);
    await run(id);
    expect(drive.folders()).toEqual(["Workflows"]);
    expect(files()).toEqual([`Invoices, version 1 (${code(id)}).md`]);
    const content = drive.liveFiles()[0].content!;
    expect(content).toContain("# Invoices");
    expect(content).toContain("Starts when you ask for it.");
    expect(content).toContain("1. Find the invoice.");
    expect(content).toContain("2. Thank them. To: client@example.test.");
    expect(content).toContain("Changes here don't change the workflow.");
    expect(content).toContain("## Lessons");
    expect(drive.shareLinks).toBe(0);
  });

  it("writes a second version and puts the first in the recycle bin", async () => {
    const id = await makeWorkflow();
    await run(id);
    await change(id, "Invoices");
    await run(id);
    expect(files()).toEqual([`Invoices, version 2 (${code(id)}).md`]);
    expect(drive.trashedFiles()).toHaveLength(1);
  });

  it("follows a rename: the old name's copy goes to the recycle bin", async () => {
    const id = await makeWorkflow("Old name");
    await run(id);
    await change(id, "New name");
    await run(id);
    expect(files()).toEqual([`New name, version 2 (${code(id)}).md`]);
  });

  it("blanks slashes and control characters in the name", async () => {
    const id = await makeWorkflow("A/B\\C\u0007D");
    await run(id);
    expect(files()).toEqual([`A B C D, version 1 (${code(id)}).md`]);
  });

  it("cuts a 300 character name with emoji to 255 bytes without breaking the end", async () => {
    const id = await makeWorkflow(`${"😀a".repeat(150)}`);
    await run(id);
    const [name] = files();
    expect(Buffer.byteLength(name)).toBeLessThanOrEqual(255);
    expect(Buffer.byteLength(name)).toBeGreaterThan(245);
    expect(name.endsWith(`, version 1 (${code(id)}).md`)).toBe(true);
    expect(name).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
    expect(name).not.toMatch(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
  });

  it("never lets a slower, older job replace a newer copy", async () => {
    const id = await makeWorkflow();
    await change(id, "Invoices");
    const stale = await captureEngineAnswers(id);
    await change(id, "Invoices");
    await run(id);
    expect(files()).toEqual([`Invoices, version 3 (${code(id)}).md`]);

    vi.stubGlobal("fetch", stale);
    await run(id);
    expect(files()).toEqual([`Invoices, version 3 (${code(id)}).md`]);
    expect(drive.trashedFiles()).toHaveLength(0);
  });

  it("does nothing when the same version is already there", async () => {
    const id = await makeWorkflow();
    await run(id);
    const uploads = drive.fileCreates;
    await run(id);
    expect(drive.fileCreates).toBe(uploads);
    expect(files()).toHaveLength(1);
  });

  it("makes one folder when two first saves run at once", async () => {
    const id = await makeWorkflow();
    const other = await makeWorkflow("Receipts");
    await Promise.all([run(id), run(other)]);
    expect(drive.folders()).toEqual(["Workflows"]);
    expect(files()).toHaveLength(2);
  });

  it("goes on without the lock when Redis does not answer", async () => {
    const id = await makeWorkflow();
    const set = vi.spyOn(memory, "set").mockRejectedValue(new Error("down"));
    await run(id);
    set.mockRestore();
    expect(files()).toHaveLength(1);
  });

  it("waits 30 seconds for a busy person, then leaves it for the next save", async () => {
    const id = await makeWorkflow();
    memory.store.set("workflow-drive-copy:u1", "someone-else");
    let waited = 0;
    await run(id, {
      sleepFn: async (ms: number) => {
        waited += ms;
      },
    });
    expect(waited).toBe(30_000);
    expect(drive.requests).toBe(0);
    expect(lines.join("\n")).toContain("drive_busy");
  });

  it("finds an older copy past the first page of a folder with 150 files", async () => {
    const id = await makeWorkflow();
    await run(id);
    const folder = drive.folderId("Workflows")!;
    for (let i = 0; i < 150; i++) drive.add(`stranger ${i}.txt`, folder);
    drive.moveToEnd(`Invoices, version 1 (${code(id)}).md`);
    await change(id, "Invoices");
    await run(id);
    expect(
      drive.liveFiles().filter((f) => f.name.includes(`(${code(id)})`)),
    ).toHaveLength(1);
    expect(files()).toContain(`Invoices, version 2 (${code(id)}).md`);
    expect(files().filter((n) => n.startsWith("stranger"))).toHaveLength(150);
  });

  it("trashes every copy of a deleted workflow and leaves other files", async () => {
    const id = await makeWorkflow();
    await run(id);
    const folder = drive.folderId("Workflows")!;
    drive.add("Someone else's notes.md", folder);
    drive.add("My own file, version 1 (zzzzzzzz).md", folder);
    engine.remove(id);
    await trashWorkflowCopy({
      userId: "u1",
      emailAccountId: "ea1",
      workflowId: id,
      fetchFn: drive.fetchFn,
      sleepFn: noSleep,
      logger,
    });
    expect(files().sort()).toEqual([
      "My own file, version 1 (zzzzzzzz).md",
      "Someone else's notes.md",
    ]);
  });

  describe("looking for the copy of a workflow", () => {
    const look = (id: string) =>
      hasWorkflowCopy({
        userId: "u1",
        emailAccountId: "ea1",
        workflowId: id,
        fetchFn: drive.fetchFn,
        sleepFn: noSleep,
        logger,
      });

    it("finds the copy, and none for another workflow's id", async () => {
      const id = await makeWorkflow();
      await run(id);
      expect(await look(id)).toBe(true);
      expect(await look("somebody-elses-workflow")).toBe(false);
    });

    it("finds none when the person has no Workflows folder yet", async () => {
      expect(await look("any-workflow")).toBe(false);
    });

    it("says true, so the clean-up still runs, when the listing fails", async () => {
      const id = await makeWorkflow();
      await run(id);
      drive.onList = () => {
        throw new Error("listing failed");
      };
      expect(await look(id)).toBe(true);
    });
  });

  it("keeps the copies of two taken-over workflows apart, also after new versions", async () => {
    engine.idPrefix = "wf-copy";
    const a = await makeWorkflow("Alpha");
    const b = await makeWorkflow("Beta");
    await run(a);
    await run(b);
    await change(a, "Alpha");
    await run(a);
    await change(b, "Beta");
    await run(b);
    expect(files().sort()).toEqual([
      `Alpha, version 2 (${code(a)}).md`,
      `Beta, version 2 (${code(b)}).md`,
    ]);
    expect(code(a)).toMatch(/^[0-9a-f]{12}$/);
    expect(code(a)).not.toBe(code(b));
  });

  it("copies the version the file read reports when a save comes between the reads", async () => {
    const id = await makeWorkflow();
    const real = engine.fetch;
    vi.stubGlobal("fetch", (async (url: string, init?: RequestInit) => {
      const answer = await real(url, init);
      if (String(url).endsWith("/file")) await change(id, "Changed");
      return answer;
    }) as typeof fetch);
    await run(id);
    expect(files()).toEqual([`Invoices, version 1 (${code(id)}).md`]);
    expect(drive.liveFiles()[0].content).toContain("# Invoices");
  });

  it("stops before the second removal when the lock is lost", async () => {
    const id = await makeWorkflow();
    await run(id);
    const folder = drive.folderId("Workflows")!;
    drive.add(`Old, version 0 (${code(id)}).md`, folder);
    await change(id, "Invoices");
    drive.onTrash = () => memory.store.delete("workflow-drive-copy:u1");
    await run(id);
    expect(drive.trashedFiles()).toHaveLength(1);
    expect(lines.join("\n")).toContain("lock_lost");
  });

  it("tries the removal after a delete once more when it loses its lock", async () => {
    const id = await makeWorkflow();
    await run(id);
    const folder = drive.folderId("Workflows")!;
    drive.add(`Old, version 0 (${code(id)}).md`, folder);
    drive.add(`Older, version 0 (${code(id)}).md`, folder);
    engine.remove(id);
    let first = true;
    drive.onTrash = () => {
      if (!first) return;
      first = false;
      memory.store.delete("workflow-drive-copy:u1");
    };
    await trashWorkflowCopy({
      userId: "u1",
      emailAccountId: "ea1",
      workflowId: id,
      fetchFn: drive.fetchFn,
      sleepFn: noSleep,
      logger,
    });
    expect(files()).toEqual([]);
    expect(lines.join("\n")).toContain("lock_lost");
  });

  it("gives up the removal after a delete when the lock is lost twice", async () => {
    const id = await makeWorkflow();
    await run(id);
    const folder = drive.folderId("Workflows")!;
    drive.add(`Old, version 0 (${code(id)}).md`, folder);
    drive.add(`Older, version 0 (${code(id)}).md`, folder);
    drive.add(`Oldest, version 0 (${code(id)}).md`, folder);
    engine.remove(id);
    drive.onTrash = () => memory.store.delete("workflow-drive-copy:u1");
    await trashWorkflowCopy({
      userId: "u1",
      emailAccountId: "ea1",
      workflowId: id,
      fetchFn: drive.fetchFn,
      sleepFn: noSleep,
      logger,
    });
    expect(drive.trashedFiles()).toHaveLength(2);
    expect(files()).toHaveLength(2);
  });

  it("checks the lock before the upload", async () => {
    const id = await makeWorkflow();
    drive.onList = () => memory.store.delete("workflow-drive-copy:u1");
    await run(id);
    expect(drive.fileCreates).toBe(0);
    expect(lines.join("\n")).toContain("lock_lost");
  });

  it("still removes older versions when the newest copy is already there", async () => {
    const id = await makeWorkflow();
    await run(id);
    const folder = drive.folderId("Workflows")!;
    drive.add(`Invoices, version 0 (${code(id)}).md`, folder);
    const uploads = drive.fileCreates;
    await run(id);
    expect(drive.fileCreates).toBe(uploads);
    expect(files()).toEqual([`Invoices, version 1 (${code(id)}).md`]);
    expect(drive.trashedFiles()).toHaveLength(1);
  });

  it("ends the reading at an empty page that names a next one", async () => {
    const id = await makeWorkflow();
    drive.emptyPageWithNext = true;
    await run(id);
    expect(lines.join("\n")).not.toContain("marker_repeated");
    expect(drive.fileCreates).toBe(1);
  });

  it("stops with a code when the drive repeats a marker", async () => {
    const id = await makeWorkflow();
    await run(id);
    drive.repeatMarker = true;
    await run(id);
    expect(lines.join("\n")).toContain("marker_repeated");
    expect(drive.fileCreates).toBe(1);
  });

  it("makes no copy of a colleague's workflow or one that is gone", async () => {
    const id = await makeWorkflow();
    engine.makePersonKnown("p2");
    prisma.enginePerson.findFirst.mockResolvedValue({
      id: "p2",
      orgId: "o1",
    } as never);
    engine.share(id, "p2");
    await run(id);
    expect(drive.folders()).toEqual([]);
    engine.remove(id);
    prisma.enginePerson.findFirst.mockResolvedValue({
      id: "p1",
      orgId: "o1",
    } as never);
    await run(id);
    expect(drive.folders()).toEqual([]);
  });

  it("does nothing, and says why in one code, when Raven Drive is off", async () => {
    const id = await makeWorkflow();
    prisma.user.findUnique.mockResolvedValue({
      pdsUserId: "u9",
      ravenDriveEnabled: false,
    } as never);
    await run(id);
    expect(drive.requests).toBe(0);
    expect(lines.join("\n")).toContain("drive_off");
  });

  it("does not fail when the drive answers 503", async () => {
    const id = await makeWorkflow();
    drive.down = 503;
    await expect(run(id)).resolves.toBeUndefined();
    expect(lines.join("\n")).toContain("drive_503");
  });

  it("puts no name, instruction, address or file name in any log line", async () => {
    const id = await makeWorkflow("Secret plan name", [
      { ...find, instruction: "Hidden instruction words." },
      reply,
    ]);
    await run(id);
    await change(id, "Another secret name");
    await run(id);
    drive.down = 503;
    await run(id);
    drive.down = null;
    await trashWorkflowCopy({
      userId: "u1",
      emailAccountId: "ea1",
      workflowId: id,
      fetchFn: drive.fetchFn,
      sleepFn: noSleep,
      logger,
    });
    const all = lines.join("\n");
    expect(lines.length).toBeGreaterThan(0);
    for (const secret of [
      "secret",
      "Hidden",
      "client@example.test",
      "Thank them",
      ".md",
      "version",
    ])
      expect(all).not.toContain(secret);
  });
});

// The answers the engine gave at one moment, replayed later.
async function captureEngineAnswers(id: string) {
  const base = "https://engine.example.test";
  const answers = new Map<string, string>();
  for (const tail of ["/versions", "/file", ""]) {
    const response = await engine.fetch(`${base}/v1/workflows/${id}${tail}`, {
      method: "GET",
      headers: headers(),
    });
    answers.set(tail, await response.text());
  }
  return async (input: string | URL | Request) => {
    const url = String(input);
    const tail = url.endsWith("/versions")
      ? "/versions"
      : url.endsWith("/file")
        ? "/file"
        : "";
    return new Response(answers.get(tail), { status: 200 });
  };
}

class FakeDrive {
  items: Item[] = [];
  requests = 0;
  fileCreates = 0;
  shareLinks = 0;
  down: number | null = null;
  onTrash: (() => void) | null = null;
  repeatMarker = false;
  emptyPageWithNext = false;
  onList: (() => void) | null = null;
  private seq = 0;
  private readonly pending = new Map<string, Item>();

  folders() {
    return this.items
      .filter((i) => i.type === "folder" && !i.trashed)
      .map((i) => i.name);
  }
  folderId(name: string) {
    return this.items.find((i) => i.type === "folder" && i.name === name)
      ?.file_id;
  }
  liveFiles() {
    return this.items.filter((i) => i.type === "file" && !i.trashed);
  }
  trashedFiles() {
    return this.items.filter((i) => i.type === "file" && i.trashed);
  }
  add(name: string, parent: string) {
    this.items.push({
      file_id: `f${++this.seq}`,
      name,
      type: "file",
      parent,
      trashed: false,
    });
  }
  // Puts a file at the end of its folder's listing, past the first page.
  moveToEnd(name: string) {
    const index = this.items.findIndex((i) => i.name === name);
    const [item] = this.items.splice(index, 1);
    this.items.push(item);
  }

  fetchFn = (async (url: string, init?: RequestInit) => {
    this.requests++;
    const path = new URL(url).pathname;
    if (this.down)
      return new Response("{}", {
        status: this.down,
        headers: { "retry-after": "0" },
      });
    if (init?.method === "PUT") {
      const file = [...this.pending.values()].find((p) =>
        url.includes(`/put-${p.file_id}-`),
      );
      if (file)
        file.content = Buffer.from(init.body as Uint8Array).toString("utf8");
      return new Response("", { status: 200 });
    }
    const body = JSON.parse(String(init?.body ?? "{}"));
    return json(this.route(path, body));
  }) as unknown as typeof fetch;

  private route(path: string, body: Record<string, any>) {
    if (path.endsWith("/v2/user/search"))
      return { items: [{ user_id: "u9", email: "anna@example.test" }] };
    if (
      path.endsWith("/v2/drive/list") ||
      path.endsWith("/v2/drive/list_my_drives")
    )
      return { items: [{ drive_id: "mine", owner_type: "user" }] };
    if (path.endsWith("/v2/file/list")) {
      const all = this.items.filter(
        (i) =>
          i.parent === body.parent_file_id &&
          !i.trashed &&
          !this.pending.has(i.file_id),
      );
      this.onList?.();
      if (this.emptyPageWithNext) return { items: [], next_marker: "next" };
      if (this.repeatMarker)
        return {
          items: all.slice(0, 1).map((i) => ({
            file_id: i.file_id,
            name: i.name,
            type: i.type,
          })),
          next_marker: "1",
        };
      const start = Number(body.marker ?? 0);
      const page = all.slice(start, start + body.limit);
      return {
        items: page.map((i) => ({
          file_id: i.file_id,
          name: i.name,
          type: i.type,
        })),
        next_marker:
          start + body.limit < all.length ? String(start + body.limit) : "",
      };
    }
    if (path.endsWith("/v2/file/create")) {
      const item: Item = {
        file_id: `f${++this.seq}`,
        name: body.name,
        type: body.type,
        parent: body.parent_file_id,
        trashed: false,
      };
      this.items.push(item);
      if (body.type === "folder")
        return { file_id: item.file_id, name: item.name };
      this.fileCreates++;
      this.pending.set(item.file_id, item);
      return {
        file_id: item.file_id,
        upload_id: `up-${item.file_id}`,
        part_info_list: [
          {
            part_number: 1,
            upload_url: `https://oss.test/put-${item.file_id}-1`,
          },
        ],
      };
    }
    if (path.endsWith("/v2/file/complete")) {
      const item = this.pending.get(body.file_id)!;
      this.pending.delete(body.file_id);
      return { name: item.name, size: Buffer.byteLength(item.content ?? "") };
    }
    if (path.endsWith("/v2/file/get")) {
      const item = this.items.find((i) => i.file_id === body.file_id);
      return item
        ? {
            file_id: item.file_id,
            name: item.name,
            size: Buffer.byteLength(item.content ?? ""),
          }
        : {};
    }
    if (path.endsWith("/v2/recyclebin/trash")) {
      const item = this.items.find((i) => i.file_id === body.file_id);
      if (item) item.trashed = true;
      this.onTrash?.();
      return {};
    }
    if (path.includes("share")) this.shareLinks++;
    return {};
  }
}

function json(data: unknown) {
  return new Response(JSON.stringify(data), { status: 200 });
}
