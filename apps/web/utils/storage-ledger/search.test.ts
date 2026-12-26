import { describe, expect, it } from "vitest";
import { storageFilesToCsv } from "./search";

describe("storage CSV export", () => {
  it("neutralizes spreadsheet formulas in every text cell", () => {
    const csv = storageFilesToCsv([
      {
        id: "row-one",
        userId: "person-one",
        emailAccountId: "mailbox-one",
        source: "raven_drive",
        fileId: "file-one",
        name: "=1+1",
        mimeType: "text/csv",
        folder: "+folder",
        sizeBytes: 1,
        modifiedAt: new Date("2026-12-26T00:00:00Z"),
        link: "https://files.invalid/one",
        sourceMessageId: null,
        owner: null,
        sourceSenderName: "@sender",
        createdAt: new Date("2026-12-26T00:00:00Z"),
        updatedAt: new Date("2026-12-26T00:00:00Z"),
      },
    ]);
    expect(csv).toContain("'=1+1");
    expect(csv).toContain("'+folder");
    expect(csv).toContain("'@sender");
  });
});
