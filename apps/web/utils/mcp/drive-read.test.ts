import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/utils/mcp/account-selection", () => ({
  resolveMcpEmailAccount: vi.fn(async () => ({
    id: "ea1",
    email: "kristen@gashley.com",
    provider: "microsoft",
  })),
}));
vi.mock("@/utils/mcp/email-tools", () => ({ mcpAccountSelectorShape: {} }));
vi.mock("@/utils/prisma");
vi.mock("@/utils/mcp/drive-link", () => ({
  assertDriveLinkActive: vi.fn(async () => undefined),
  checkDriveAccountMatch: vi.fn(async () => ({ ok: true })),
}));

import prisma from "@/utils/prisma";
import { readDriveFileForMcp } from "@/utils/mcp/drive-read";

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never;
const json = (data: unknown) =>
  new Response(JSON.stringify(data), { status: 200 });

function drive(meta: Record<string, unknown>, fileText = "hello from drive") {
  const calls: { url: string; body: Record<string, unknown> }[] = [];
  const fetchFn = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.startsWith("https://files.example/"))
      return new Response(fileText, { status: 200 });
    const body = JSON.parse(String(init?.body));
    calls.push({ url, body });
    if (url.endsWith("/v2/user/search"))
      return json({ items: [{ user_id: "u9", email: "kristen@gashley.com" }] });
    if (url.endsWith("/v2/drive/list"))
      return json({ items: [{ drive_id: "mine" }] });
    if (url.endsWith("/v2/file/get")) return json(meta);
    if (url.endsWith("/v2/file/get_download_url"))
      return json({ url: "https://files.example/f1" });
    return json({});
  }) as unknown as typeof fetch;
  return { calls, fetchFn };
}

const base = { userId: "u", logger };

describe("read_drive_file", () => {
  beforeEach(() => {
    vi.stubEnv("PDS_DOMAIN_ID", "gfm");
    vi.stubEnv("PDS_ACCESS_KEY_ID", "kid");
    vi.stubEnv("PDS_ACCESS_KEY_SECRET", "secret");
    vi.stubEnv("PDS_API_KEY", "");
    vi.stubEnv("PDS_API_KEY_OWNER_EMAILS", "");
    vi.mocked(prisma.user.findUnique).mockResolvedValue({
      pdsUserId: "u9",
      ravenDriveEnabled: true,
    } as never);
  });

  it("reads a text file from the caller's own drive", async () => {
    const { calls, fetchFn } = drive({
      name: "notes.txt",
      type: "file",
      size: 16,
      content_type: "text/plain",
    });
    const result = await readDriveFileForMcp({
      ...base,
      fetchFn,
      itemId: "f1",
    });
    expect(result.readable).toBe(true);
    expect(result.text).toContain("hello from drive");
    expect(result.file.name).toBe("notes.txt");
    for (const call of calls.filter((c) => c.url.includes("/v2/file/")))
      expect(call.body.drive_id).toBe("mine");
  });

  it("refuses folders, the top of the space and files over 100 MB", async () => {
    await expect(
      readDriveFileForMcp({
        ...base,
        fetchFn: drive({ name: "Legal", type: "folder" }).fetchFn,
        itemId: "f1",
      }),
    ).rejects.toThrow("folder");
    await expect(
      readDriveFileForMcp({
        ...base,
        fetchFn: drive({}).fetchFn,
        itemId: "root",
      }),
    ).rejects.toThrow("Pick a file");
    await expect(
      readDriveFileForMcp({
        ...base,
        fetchFn: drive({
          name: "big.bin",
          type: "file",
          size: 200 * 1024 * 1024,
        }).fetchFn,
        itemId: "f1",
      }),
    ).rejects.toThrow("100 MB");
  });
});
