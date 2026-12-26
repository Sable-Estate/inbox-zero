import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import { searchStorageFiles, storageFilesToCsv } from "./search";

vi.mock("@/utils/prisma");

type FixtureFileRow = {
  id: string;
  emailAccountId: string;
  userId: string;
  name: string;
  source: string;
  mimeType: string;
  folderPath: string;
  sizeBytes: bigint;
  providerModifiedAt: Date;
  webUrl: string;
  sourceMessageId: string | null;
  deletedAt: Date | null;
  fileId: string;
  ownerEmail: string | null;
};

function makeFileRow(
  id: string,
  emailAccountId: string,
  modifiedIso: string,
  overrides: Partial<FixtureFileRow> = {},
): FixtureFileRow {
  return {
    id,
    emailAccountId,
    userId: "user_1",
    name: `${id}.pdf`,
    source: "google",
    mimeType: "application/pdf",
    folderPath: "/Contracts",
    sizeBytes: BigInt(1024),
    providerModifiedAt: new Date(modifiedIso),
    webUrl: `https://drive.google.com/file/d/${id}/view`,
    sourceMessageId: null,
    deletedAt: null,
    fileId: `file-${id}`,
    ownerEmail: null,
    ...overrides,
  };
}

describe("searchStorageFiles", () => {
  const fixtureFiles: FixtureFileRow[] = [
    makeFileRow(
      "other-user-file",
      "acc_other_user",
      "2026-03-21T10:00:00.000Z",
      {
        userId: "user_2",
      },
    ),
    makeFileRow("acc3-1", "acc_3", "2026-03-20T10:00:00.000Z"),
    makeFileRow("acc3-2", "acc_3", "2026-03-19T10:00:00.000Z"),
    makeFileRow("acc3-3", "acc_3", "2026-03-18T10:00:00.000Z"),
    makeFileRow("acc1-1", "acc_1", "2026-03-15T10:00:00.000Z"),
    makeFileRow("acc2-1", "acc_2", "2026-03-14T10:00:00.000Z"),
    makeFileRow("acc1-2", "acc_1", "2026-03-12T10:00:00.000Z"),
  ];

  beforeEach(() => {
    vi.clearAllMocks();
    prisma.orgTeamMember.findMany.mockResolvedValue([]);
    prisma.storageFile.findMany.mockImplementation((async (args?: {
      where?: {
        deletedAt?: null;
        emailAccount?: {
          userId?: string;
          id?: string | { in?: string[] };
        };
        AND?: Array<{
          sourceMessageId?: { in?: string[] };
        }>;
      };
      take?: number;
    }) => {
      const filtered = fixtureFiles.filter((file) => {
        if (args?.where?.deletedAt === null && file.deletedAt !== null) {
          return false;
        }
        const scope = args?.where?.emailAccount;
        if (scope?.userId && file.userId !== scope.userId) return false;
        if (typeof scope?.id === "string" && file.emailAccountId !== scope.id) {
          return false;
        }
        if (
          scope?.id &&
          typeof scope.id === "object" &&
          Array.isArray(scope.id.in) &&
          !scope.id.in.includes(file.emailAccountId)
        ) {
          return false;
        }
        for (const clause of args?.where?.AND ?? []) {
          if (
            clause.sourceMessageId?.in &&
            (!file.sourceMessageId ||
              !clause.sourceMessageId.in.includes(file.sourceMessageId))
          ) {
            return false;
          }
        }
        return true;
      });

      filtered.sort(
        (a, b) =>
          b.providerModifiedAt.getTime() - a.providerModifiedAt.getTime() ||
          a.id.localeCompare(b.id),
      );

      return typeof args?.take === "number"
        ? filtered.slice(0, args.take)
        : filtered;
    }) as never);
  });

  it("filters two of three accounts in the database query so count and nextCursor are accurate", async () => {
    const pageOfTwo = await searchStorageFiles({
      userId: "user_1",
      emailAccountIds: ["acc_1", "acc_2"],
      filters: { limit: 2 },
    });

    expect(prisma.storageFile.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          emailAccount: {
            userId: "user_1",
            id: { in: ["acc_1", "acc_2"] },
          },
        }),
        take: 3,
      }),
    );
    expect(pageOfTwo.files.map((file) => file.id)).toEqual([
      "acc1-1",
      "acc2-1",
    ]);
    expect(pageOfTwo.nextCursor).toBe("acc2-1");

    const allThree = await searchStorageFiles({
      userId: "user_1",
      emailAccountIds: ["acc_1", "acc_2"],
      filters: { limit: 3 },
    });

    expect(allThree.files.map((file) => file.id)).toEqual([
      "acc1-1",
      "acc2-1",
      "acc1-2",
    ]);
    expect(allThree.nextCursor).toBeUndefined();
  });

  it("scopes senderEmail lookups to the requested account ids", async () => {
    prisma.emailMessage.findMany.mockResolvedValue([
      { messageId: "msg-acc1" },
    ] as never);

    await searchStorageFiles({
      userId: "user_1",
      emailAccountIds: ["acc_1", "acc_2"],
      filters: { senderEmail: "alice@example.com", limit: 10 },
    });

    expect(prisma.emailMessage.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          emailAccount: {
            userId: "user_1",
            id: { in: ["acc_1", "acc_2"] },
          },
        }),
      }),
    );
  });

  it("returns the provider fileId and owner for each file", async () => {
    prisma.storageFile.findMany.mockResolvedValue([
      makeFileRow("acc1-1", "acc_1", "2026-03-15T10:00:00.000Z", {
        fileId: "drive-file-9",
        ownerEmail: "owner@example.com",
      }),
    ] as never);

    const result = await searchStorageFiles({
      userId: "user_1",
      emailAccountId: "acc_1",
      filters: { limit: 10 },
    });

    expect(result.files[0].fileId).toBe("drive-file-9");
    expect(result.files[0].owner).toBe("owner@example.com");
  });

  it("lists files of all the user's own mailboxes when no mailbox id is given", async () => {
    const result = await searchStorageFiles({
      userId: "user_1",
      filters: { limit: 50 },
    });

    const accountIds = new Set(result.files.map((file) => file.emailAccountId));
    expect(accountIds.has("acc_1")).toBe(true);
    expect(accountIds.has("acc_2")).toBe(true);
    expect(accountIds.has("acc_3")).toBe(true);
    expect(accountIds.has("acc_other_user")).toBe(false);
  });

  it("returns nothing when the mailbox id belongs to another user", async () => {
    const result = await searchStorageFiles({
      userId: "user_1",
      emailAccountId: "acc_other_user",
      filters: { limit: 50 },
    });
    expect(result.files).toEqual([]);
  });

  it("returns the drives that have files, in label order, when asked", async () => {
    vi.mocked(prisma.storageFile.groupBy).mockResolvedValue([
      { source: "box" },
      { source: "google" },
    ] as never);

    const result = await searchStorageFiles({
      userId: "user_1",
      filters: { limit: 10 },
      withSources: true,
    });

    expect(result.sources).toEqual(["google", "box"]);
    expect(prisma.storageFile.groupBy).toHaveBeenCalledWith(
      expect.objectContaining({
        by: ["source"],
        where: expect.objectContaining({
          deletedAt: null,
          emailAccount: { userId: "user_1" },
        }),
      }),
    );
  });

  it("does not query sources unless asked", async () => {
    const result = await searchStorageFiles({
      userId: "user_1",
      emailAccountId: "acc_1",
      filters: { limit: 10 },
    });
    expect(result.sources).toEqual([]);
    expect(prisma.storageFile.groupBy).not.toHaveBeenCalled();
  });

  it("returns the sender name of the email a file came with when asked", async () => {
    prisma.storageFile.findMany.mockResolvedValue([
      makeFileRow("acc1-1", "acc_1", "2026-03-15T10:00:00.000Z", {
        sourceMessageId: "msg-1",
      }),
    ] as never);
    prisma.emailMessage.findMany.mockResolvedValue([
      {
        emailAccountId: "acc_1",
        messageId: "msg-1",
        fromName: "Tom Reyes",
        from: "tom@example.com",
      },
    ] as never);

    const result = await searchStorageFiles({
      userId: "user_1",
      emailAccountId: "acc_1",
      filters: { limit: 10 },
      withSenders: true,
    });

    expect(result.files[0].sourceSenderName).toBe("Tom Reyes");
  });

  it("filters to one folder when a folder is given", async () => {
    await searchStorageFiles({
      userId: "user_1",
      emailAccountId: "acc_1",
      filters: { folder: "/Contracts", limit: 10 },
    });
    expect(prisma.storageFile.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          AND: expect.arrayContaining([{ folderPath: "/Contracts" }]),
        }),
      }),
    );
  });
});

describe("CSV export", () => {
  it("neutralizes spreadsheet formulas in text cells", () => {
    const csv = storageFilesToCsv([
      {
        id: "row-one",
        fileId: "file-one",
        emailAccountId: "mailbox-one",
        name: "=1+1",
        source: "raven_drive",
        sourceLabel: "Raven Drive",
        mimeType: "text/csv",
        folder: "+folder",
        sizeBytes: 1,
        modifiedAt: new Date("2026-12-26T00:00:00Z"),
        link: "https://files.invalid/one",
        sourceMessageId: null,
        owner: null,
        sourceSenderName: "@sender",
        spaceId: null,
        spaceName: null,
        openUrl: null,
      },
    ]);
    expect(csv).toContain("'=1+1");
    expect(csv).toContain("'+folder");
  });
});
