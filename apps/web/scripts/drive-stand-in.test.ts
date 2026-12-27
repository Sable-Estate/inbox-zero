import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createScopedLogger } from "@/utils/logger";
import type { PdsConfig } from "@/utils/mcp/pds";
import { saveNewVersion } from "@/utils/mcp/pds-overwrite";
// @ts-expect-error the stand-in is a plain script
import { startDriveStandIn } from "./drive-stand-in.mjs";

type Stand = Awaited<ReturnType<typeof startDriveStandIn>>;
let stand: Stand;
let fetchFn: typeof fetch;
const config: PdsConfig = {
  domainId: "d",
  apiKey: "k",
  parentFileId: "root",
  endpoint: "https://stand-in.test",
  shareBaseUrl: "https://s/",
};

beforeAll(async () => {
  stand = await startDriveStandIn({ publicBase: "https://stand-in.test" });
  fetchFn = ((input: RequestInfo | URL, init?: RequestInit) =>
    fetch(
      String(input).replace(
        "https://stand-in.test",
        stand.url.replace(
          "https://stand-in.test",
          `http://localhost:${stand.port}`,
        ),
      ),
      init,
    )) as typeof fetch;
});
afterAll(() => stand.close());

const call = async (path: string, body: object) =>
  (
    await fetchFn(`https://stand-in.test${path}`, {
      method: "POST",
      body: JSON.stringify(body),
    })
  ).json();

describe("drive stand-in", () => {
  it("lists made-up files", async () => {
    const list = await call("/v2/file/list", {
      drive_id: stand.driveId,
      parent_file_id: "root",
    });
    expect(list.items.map((i: { name: string }) => i.name)).toEqual(
      expect.arrayContaining([
        "Projects",
        "Meeting notes.docx",
        "Budget.xlsx",
        "Plan.pptx",
      ]),
    );
    expect((await call("/v2/drive/list_my_drives", {})).items).toHaveLength(1);
  });

  it("keeps the older version when the same file is saved again", async () => {
    const file = stand.find("Meeting notes.docx");
    const before = (
      await call("/v2/file/list_revision", {
        drive_id: stand.driveId,
        file_id: file.file_id,
      })
    ).items;
    await saveNewVersion({
      config,
      driveId: stand.driveId,
      fileId: file.file_id,
      size: 5,
      body: new Blob(["hello"]).stream(),
      fetchFn,
      logger: createScopedLogger("test"),
    });
    const after = (
      await call("/v2/file/list_revision", {
        drive_id: stand.driveId,
        file_id: file.file_id,
      })
    ).items;
    expect(after).toHaveLength(before.length + 1);
    expect(stand.readCurrent(file.file_id).toString()).toBe("hello");
    expect(file.name).toBe("Meeting notes.docx");

    const restored = await call("/v2/file/restore_revision", {
      drive_id: stand.driveId,
      file_id: file.file_id,
      revision_id: before[0].revision_id,
    });
    expect(restored.size).toBe(before[0].size);
    const revision = await call("/v2/file/get_revision", {
      file_id: file.file_id,
      revision_id: after[0].revision_id,
    });
    expect(typeof revision.url).toBe("string");
  });

  it("answers the user search and download calls", async () => {
    expect(
      (await call("/v2/user/search", { email: "trial@example.test" })).items,
    ).toHaveLength(1);
    const file = stand.find("readme.txt");
    const { url } = await call("/v2/file/get_download_url", {
      drive_id: stand.driveId,
      file_id: file.file_id,
    });
    expect(await (await fetchFn(url)).text()).toContain("made-up");
  });
});
