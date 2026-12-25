import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import { searchStorageFiles } from "./search";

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
});
