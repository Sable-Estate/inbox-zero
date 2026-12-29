import { describe, expect, it } from "vitest";
import { getConnectionKey } from "@/utils/storage-ledger/sync";

describe("getConnectionKey", () => {
  it("keeps the existing keys unchanged", () => {
    expect(
      getConnectionKey({
        source: "google",
        emailAccountId: "a",
        driveConnectionId: "d1",
      }),
    ).toBe("d1");
    expect(
      getConnectionKey({
        source: "raven_drive",
        emailAccountId: "a",
        driveConnectionId: null,
      }),
    ).toBe("raven:a");
  });

  it("namespaces a StorageConnection id so it cannot collide with a DriveConnection id", () => {
    expect(
      getConnectionKey({
        source: "dropbox",
        emailAccountId: "a",
        driveConnectionId: null,
        storageConnectionId: "s1",
      }),
    ).toBe("storage:s1");
  });
});
