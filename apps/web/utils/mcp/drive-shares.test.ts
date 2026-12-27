import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/prisma";
import { redis } from "@/utils/redis";
import { createPdsShareLink, getPdsConfig, pdsCall } from "@/utils/mcp/pds";
import { resolveDriveSpace } from "@/utils/mcp/drive-folders";

const uncertainShares = vi.hoisted(() => new Map<string, unknown>());

vi.mock("@/utils/prisma");
vi.mock("@/utils/redis", () => ({
  redis: {
    get: vi.fn(async (key: string) => uncertainShares.get(key) ?? null),
    set: vi.fn(
      async (
        key: string,
        value: unknown,
        options?: { nx?: boolean; ex?: number },
      ) => {
        if (options?.nx && uncertainShares.has(key)) return null;
        uncertainShares.set(key, value);
        return "OK";
      },
    ),
    del: vi.fn(async (key: string) => {
      uncertainShares.delete(key);
    }),
  },
}));
vi.mock("@/utils/mcp/pds", () => ({
  createPdsShareLink: vi.fn(),
  getPdsConfig: vi.fn(),
  pdsCall: vi.fn(),
}));
vi.mock("@/utils/mcp/drive-folders", () => ({ resolveDriveSpace: vi.fn() }));

import {
  createDriveShare,
  listDriveShares,
  shareExpiryOptions,
  stopDriveShare,
} from "./drive-shares";

const logger = { info: vi.fn() } as never;
const base = { userId: "person-one", emailAccountId: "mailbox-one", logger };
const ownSpace = {
  driveId: "own-space",
  spaceKind: "own",
  driveConfig: { shareBaseUrl: "https://links.invalid/" },
  fetchFn: vi.fn(),
};
const teamSpace = {
  ...ownSpace,
  driveId: "team-space",
  spaceKind: "team",
  driveConfig: {
    shareBaseUrl: "https://links.invalid/",
    userId: "drive-person",
  },
};

beforeEach(() => {
  uncertainShares.clear();
  vi.clearAllMocks();
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-26T12:00:00Z"));
  vi.mocked(resolveDriveSpace).mockResolvedValue(ownSpace as never);
  vi.mocked(pdsCall).mockResolvedValue({} as never);
  vi.mocked(getPdsConfig).mockReturnValue({
    shareBaseUrl: "https://links.invalid/",
    accessKeyId: "server-key",
    accessKeySecret: "server-secret",
  } as never);
  vi.mocked(createPdsShareLink).mockResolvedValue({
    shareId: "share-one",
    url: "https://links.invalid/share-one",
    password: undefined,
    expiresAt: "2027-01-02T12:00:00.000Z",
  });
  vi.mocked(prisma.ravenDriveLink.create).mockResolvedValue({} as never);
});

describe("Raven Drive sharing", () => {
  it("fills the default and longest dates", () => {
    expect(shareExpiryOptions()).toEqual({
      defaultDate: "2027-01-02",
      maxDate: "2027-01-25",
    });
  });

  it("creates a creator-owned record and lists only that person's working links", async () => {
    await createDriveShare({
      ...base,
      itemId: "item-one",
      expiresAt: "2027-01-02",
    });
    expect(prisma.ravenDriveLink.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        userId: "person-one",
        spaceId: "own-space",
        itemId: "item-one",
        shareId: "share-one",
      }),
    });
    vi.mocked(prisma.ravenDriveLink.findMany).mockResolvedValue([
      { shareId: "share-one", expiresAt: new Date("2027-01-02T12:00:00Z") },
    ] as never);
    expect(await listDriveShares({ ...base, itemId: "item-one" })).toEqual([
      {
        shareId: "share-one",
        expiresAt: "2027-01-02T12:00:00.000Z",
        url: "https://links.invalid/share-one",
      },
    ]);
    expect(prisma.ravenDriveLink.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          userId: "person-one",
          itemId: "item-one",
        }),
      }),
    );
  });

  it("makes no second link while the first is still being created", async () => {
    let finishFirst!: (link: {
      shareId: string;
      url: string;
      expiresAt: string;
    }) => void;
    vi.mocked(createPdsShareLink).mockReturnValueOnce(
      new Promise((resolve) => {
        finishFirst = resolve;
      }) as never,
    );
    const input = { ...base, itemId: "item-one", expiresAt: "2027-01-02" };
    const first = createDriveShare(input);
    await vi.waitFor(() => expect(createPdsShareLink).toHaveBeenCalledTimes(1));
    await expect(createDriveShare(input)).rejects.toThrow(
      "A link is being made. Try again in a moment.",
    );
    finishFirst({
      shareId: "share-one",
      url: "https://links.invalid/share-one",
      expiresAt: "2027-01-02T12:00:00.000Z",
    });
    await expect(first).resolves.toMatchObject({ shareId: "share-one" });
    expect(createPdsShareLink).toHaveBeenCalledTimes(1);
  });

  it("lists team links without an admin key", async () => {
    vi.mocked(getPdsConfig).mockReturnValue({
      shareBaseUrl: "https://links.invalid/",
    } as never);
    vi.mocked(prisma.ravenDriveLink.findMany).mockResolvedValue([
      { shareId: "share-one", expiresAt: new Date("2027-01-02T12:00:00Z") },
    ] as never);
    await expect(
      listDriveShares({ ...base, spaceId: "team-space", itemId: "item-one" }),
    ).resolves.toHaveLength(1);
    expect(resolveDriveSpace).not.toHaveBeenCalled();
  });

  it("cancels a provider link when its creator-owned record cannot be saved", async () => {
    vi.mocked(prisma.ravenDriveLink.create).mockRejectedValue(
      new Error("made-up database failure"),
    );
    await expect(
      createDriveShare({
        ...base,
        itemId: "item-one",
        expiresAt: "2027-01-02",
      }),
    ).rejects.toThrow("No share link was made");
    expect(pdsCall).toHaveBeenCalledWith(
      expect.anything(),
      "/v2/share_link/cancel",
      { drive_id: "own-space", share_id: "share-one" },
      expect.anything(),
      expect.anything(),
    );
  });

  it("retries the record before cancelling the provider link", async () => {
    vi.mocked(prisma.ravenDriveLink.create)
      .mockRejectedValueOnce(new Error("made-up database failure"))
      .mockResolvedValueOnce({} as never);
    await expect(
      createDriveShare({
        ...base,
        itemId: "item-one",
        expiresAt: "2027-01-02",
      }),
    ).resolves.toMatchObject({ shareId: "share-one" });
    expect(pdsCall).not.toHaveBeenCalled();
    expect(prisma.ravenDriveLink.create).toHaveBeenCalledTimes(2);
  });

  it("keeps a recorded link when marker cleanup fails", async () => {
    vi.mocked(redis.del).mockRejectedValueOnce(
      new Error("made-up redis error"),
    );
    await expect(
      createDriveShare({
        ...base,
        itemId: "item-one",
        expiresAt: "2027-01-02",
      }),
    ).resolves.toMatchObject({ shareId: "share-one" });
    expect(prisma.ravenDriveLink.create).toHaveBeenCalledTimes(1);
    expect(pdsCall).not.toHaveBeenCalled();
  });

  it("reports an uncertain link when its marker cannot be refreshed", async () => {
    vi.mocked(prisma.ravenDriveLink.create).mockRejectedValue(
      new Error("made-up database failure"),
    );
    vi.mocked(pdsCall).mockRejectedValue(new Error("made-up network failure"));
    vi.mocked(redis.set)
      .mockImplementationOnce(async () => "OK")
      .mockRejectedValueOnce(new Error("made-up redis error"));
    await expect(
      createDriveShare({
        ...base,
        itemId: "item-one",
        expiresAt: "2027-01-02",
      }),
    ).rejects.toThrow("A share link may exist");
  });

  it("reports an uncertain link and does not create another on retry", async () => {
    vi.mocked(prisma.ravenDriveLink.create).mockRejectedValue(
      new Error("made-up database failure"),
    );
    vi.mocked(pdsCall).mockRejectedValue(new Error("made-up network failure"));
    const attempt = () =>
      createDriveShare({
        ...base,
        itemId: "item-one",
        expiresAt: "2027-01-02",
      });
    await expect(attempt()).rejects.toThrow(
      "A share link may exist, but nobody else has received it",
    );
    expect(prisma.ravenDriveLink.create).toHaveBeenCalledTimes(3);
    expect(pdsCall).toHaveBeenCalledTimes(3);
    await expect(attempt()).rejects.toThrow(
      "A link is being made. Try again in a moment.",
    );
    expect(createPdsShareLink).toHaveBeenCalledTimes(1);
    expect(prisma.ravenDriveLink.create).toHaveBeenCalledTimes(3);
  });

  it("lists and stops a live link whose record could not be saved", async () => {
    vi.mocked(prisma.ravenDriveLink.create).mockRejectedValue(
      new Error("made-up database failure"),
    );
    vi.mocked(pdsCall).mockRejectedValue(new Error("made-up network failure"));
    await expect(
      createDriveShare({
        ...base,
        itemId: "item-one",
        expiresAt: "2027-01-02",
      }),
    ).rejects.toThrow("A share link may exist");
    vi.mocked(prisma.ravenDriveLink.findMany).mockResolvedValue([]);
    await expect(
      listDriveShares({ ...base, itemId: "item-one" }),
    ).resolves.toEqual([
      {
        shareId: "share-one",
        expiresAt: "2027-01-02T12:00:00.000Z",
        url: "https://links.invalid/share-one",
      },
    ]);
    vi.mocked(prisma.ravenDriveLink.findFirst).mockResolvedValue(null);
    vi.mocked(pdsCall).mockResolvedValue({} as never);
    await expect(
      stopDriveShare({ ...base, shareId: "share-one" }),
    ).resolves.toEqual({ stopped: true });
    await expect(
      listDriveShares({ ...base, itemId: "item-one" }),
    ).resolves.toEqual([]);
  });

  it("uses the maker's drive user id in a team space and hides sharing without one", async () => {
    vi.mocked(resolveDriveSpace).mockResolvedValue(teamSpace as never);
    await createDriveShare({
      ...base,
      spaceId: "team-space",
      itemId: "item-one",
      expiresAt: "2027-01-02",
    });
    expect(createPdsShareLink).toHaveBeenCalledWith(
      expect.objectContaining({
        config: expect.objectContaining({ userId: "drive-person" }),
      }),
    );
    vi.mocked(resolveDriveSpace).mockResolvedValue({
      ...teamSpace,
      driveConfig: { shareBaseUrl: "https://links.invalid/" },
    } as never);
    await expect(
      createDriveShare({
        ...base,
        spaceId: "team-space",
        itemId: "item-one",
        expiresAt: "2027-01-02",
      }),
    ).rejects.toThrow("needs your Raven Drive user");
  });

  it("ends links at the end of the chosen last day", async () => {
    await createDriveShare({
      ...base,
      itemId: "item-one",
      expiresAt: "2027-01-25",
    });
    expect(createPdsShareLink).toHaveBeenCalledWith(
      expect.objectContaining({ expiration: "2027-01-25T23:59:59.999Z" }),
    );
  });

  it("rejects dates beyond the maximum", async () => {
    await expect(
      createDriveShare({
        ...base,
        itemId: "item-one",
        expiresAt: "2027-02-01",
      }),
    ).rejects.toThrow("within the allowed");
    expect(createPdsShareLink).not.toHaveBeenCalled();
  });

  it("lets a former team member list and stop only their own links", async () => {
    vi.mocked(resolveDriveSpace).mockRejectedValue(
      new Error("membership ended"),
    );
    vi.mocked(prisma.ravenDriveLink.findMany).mockResolvedValue([
      { shareId: "share-one", expiresAt: new Date("2027-01-02T12:00:00Z") },
    ] as never);
    await expect(
      listDriveShares({ ...base, spaceId: "team-space", itemId: "item-one" }),
    ).resolves.toHaveLength(1);
    expect(resolveDriveSpace).not.toHaveBeenCalled();
    vi.mocked(prisma.ravenDriveLink.findFirst).mockResolvedValue({
      userId: "person-one",
      shareId: "share-one",
      spaceId: "team-space",
    } as never);
    await stopDriveShare({ ...base, shareId: "share-one" });
    expect(resolveDriveSpace).toHaveBeenCalledWith(
      expect.objectContaining({ spaceId: "team-space" }),
    );
    expect(pdsCall).toHaveBeenCalledWith(
      expect.objectContaining({ accessKeyId: "server-key", apiKey: undefined }),
      "/v2/share_link/cancel",
      { drive_id: "team-space", share_id: "share-one" },
      expect.anything(),
      expect.anything(),
    );
  });

  it("clears a stopped provider link but preserves rows after other failures", async () => {
    vi.mocked(prisma.ravenDriveLink.findFirst).mockResolvedValue({
      userId: "person-one",
      shareId: "share-one",
      spaceId: "own-space",
    } as never);
    vi.mocked(pdsCall).mockRejectedValueOnce(
      Object.assign(new Error("made-up refusal"), { status: 404 }),
    );
    await expect(
      stopDriveShare({ ...base, shareId: "share-one" }),
    ).resolves.toEqual({ stopped: true });
    expect(prisma.ravenDriveLink.deleteMany).toHaveBeenCalledTimes(1);

    vi.mocked(pdsCall)
      .mockRejectedValueOnce(
        Object.assign(new Error("made-up refusal"), { status: 500 }),
      )
      .mockRejectedValueOnce(
        Object.assign(new Error("made-up refusal"), { status: 500 }),
      );
    await expect(
      stopDriveShare({ ...base, shareId: "share-one" }),
    ).rejects.toThrow("made-up refusal");
    expect(prisma.ravenDriveLink.deleteMany).toHaveBeenCalledTimes(1);
  });

  it("stops a shared-key link with the caller's drive settings", async () => {
    vi.mocked(resolveDriveSpace).mockResolvedValue({
      ...ownSpace,
      driveConfig: { shareBaseUrl: "https://links.invalid/", apiKey: "shared" },
    } as never);
    vi.mocked(getPdsConfig).mockReturnValue({
      shareBaseUrl: "https://links.invalid/",
    } as never);
    vi.mocked(prisma.ravenDriveLink.findFirst).mockResolvedValue({
      userId: "person-one",
      shareId: "share-one",
      spaceId: "own-space",
    } as never);
    await expect(
      stopDriveShare({ ...base, shareId: "share-one" }),
    ).resolves.toEqual({ stopped: true });
    expect(pdsCall).toHaveBeenCalledWith(
      expect.objectContaining({ apiKey: "shared" }),
      "/v2/share_link/cancel",
      { drive_id: "own-space", share_id: "share-one" },
      expect.anything(),
      expect.anything(),
    );
    expect(getPdsConfig).not.toHaveBeenCalled();
  });

  it("stops only a share id belonging to the caller", async () => {
    vi.mocked(prisma.ravenDriveLink.findFirst).mockResolvedValue(null);
    await expect(
      stopDriveShare({ ...base, shareId: "other-share" }),
    ).rejects.toThrow("not found");
    expect(pdsCall).not.toHaveBeenCalled();
    vi.mocked(prisma.ravenDriveLink.findFirst).mockResolvedValue({
      userId: "person-one",
      shareId: "share-one",
      spaceId: "own-space",
    } as never);
    await stopDriveShare({ ...base, shareId: "share-one" });
    expect(pdsCall).toHaveBeenCalledWith(
      expect.anything(),
      "/v2/share_link/cancel",
      { drive_id: "own-space", share_id: "share-one" },
      expect.anything(),
      expect.anything(),
    );
  });
});
