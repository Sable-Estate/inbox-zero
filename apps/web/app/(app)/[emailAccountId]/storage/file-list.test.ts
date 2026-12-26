import { describe, expect, it } from "vitest";
import {
  appendUniqueFiles,
  formatFileSize,
  storageFileKey,
  type StorageFileItem,
} from "./file-list";

function file(
  id: string,
  fileId: string,
  overrides: Partial<StorageFileItem> = {},
): StorageFileItem {
  return {
    id,
    emailAccountId: "acc_1",
    name: `${fileId}.pdf`,
    source: "google",
    sourceLabel: "Google Drive",
    spaceId: null,
    spaceName: null,
    openUrl: null,
    mimeType: "application/pdf",
    folder: "/Contracts",
    sizeBytes: 1024,
    modifiedAt: new Date("2026-03-20T10:00:00.000Z"),
    link: `https://drive.google.com/file/d/${fileId}/view`,
    sourceMessageId: null,
    fileId,
    owner: null,
    sourceSenderName: null,
    ...overrides,
  };
}

describe("storageFileKey", () => {
  it("is the source and the provider file id, not the row id", () => {
    expect(storageFileKey(file("row-a", "f1"))).toBe("google:f1");
    expect(storageFileKey(file("row-b", "f1"))).toBe("google:f1");
    expect(storageFileKey(file("row-c", "f1", { source: "box" }))).toBe(
      "box:f1",
    );
  });
});

describe("appendUniqueFiles", () => {
  it("shows a file reached through two mailboxes once on the same page", () => {
    const page = [
      file("row-a", "f1", { emailAccountId: "acc_1" }),
      file("row-b", "f1", { emailAccountId: "acc_2" }),
      file("row-c", "f2"),
    ];
    const merged = appendUniqueFiles([], page);
    expect(merged.map((f) => f.id)).toEqual(["row-a", "row-c"]);
  });

  it("shows the file once when its two rows fall on different pages", () => {
    const first = appendUniqueFiles(
      [],
      [file("row-a", "f1", { emailAccountId: "acc_1" }), file("row-c", "f2")],
    );
    const second = appendUniqueFiles(first, [
      file("row-b", "f1", { emailAccountId: "acc_2" }),
      file("row-d", "f3"),
    ]);
    expect(second.map((f) => f.id)).toEqual(["row-a", "row-c", "row-d"]);
    // The winning row is the first in sort order, kept from page one.
    expect(second[0].emailAccountId).toBe("acc_1");
  });

  it("keeps the first row when the same file changes and reappears later", () => {
    const first = appendUniqueFiles([], [file("row-a", "f1")]);
    const changed = file("row-a2", "f1", {
      modifiedAt: new Date("2026-03-21T10:00:00.000Z"),
      name: "renamed.pdf",
    });
    const second = appendUniqueFiles(first, [changed, file("row-d", "f3")]);
    expect(second.map((f) => f.id)).toEqual(["row-a", "row-d"]);
  });

  it("never drops a distinct file while skipping duplicates", () => {
    const first = appendUniqueFiles([], [file("row-a", "f1")]);
    const second = appendUniqueFiles(first, [
      file("row-b", "f1", { emailAccountId: "acc_2" }),
      file("row-c", "f2"),
      file("row-d", "f3", { source: "box" }),
    ]);
    expect(second.map((f) => f.fileId)).toEqual(["f1", "f2", "f3"]);
  });

  it("returns the same array when a page adds nothing new", () => {
    const first = appendUniqueFiles([], [file("row-a", "f1")]);
    const second = appendUniqueFiles(first, [
      file("row-b", "f1", { emailAccountId: "acc_2" }),
    ]);
    expect(second).toBe(first);
  });
});

describe("formatFileSize", () => {
  it("formats bytes, kilobytes and megabytes", () => {
    expect(formatFileSize(null)).toBe("");
    expect(formatFileSize(512)).toBe("512 B");
    expect(formatFileSize(2048)).toBe("2.0 KB");
    expect(formatFileSize(5 * 1024 * 1024)).toBe("5.0 MB");
  });
});
