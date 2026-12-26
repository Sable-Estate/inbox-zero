import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/prisma";
import {
  getPersonalRavenDriveAvailability,
  ownDrive,
  resolveDriveSpace,
} from "@/utils/mcp/drive-folders";
import { listTeamSpaces } from "@/utils/mcp/team-spaces";
import { pdsCall } from "@/utils/mcp/pds";

vi.mock("@/utils/prisma");
vi.mock("@/utils/mcp/drive-folders", () => ({
  getPersonalRavenDriveAvailability: vi.fn(),
  ownDrive: vi.fn(),
  resolveDriveSpace: vi.fn(),
}));
vi.mock("@/utils/mcp/team-spaces", () => ({ listTeamSpaces: vi.fn() }));
vi.mock("@/utils/mcp/pds", () => ({ pdsCall: vi.fn() }));

import { listRavenDriveSpaces } from "./drive-screen";
const logger = { info: vi.fn() } as never;

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(prisma.emailAccount.findMany).mockResolvedValue([
    { id: "mailbox-one", email: "one@example.invalid" },
    { id: "mailbox-two", email: "two@example.invalid" },
  ] as never);
  vi.mocked(getPersonalRavenDriveAvailability).mockResolvedValue({
    ready: true,
  });
  vi.mocked(ownDrive).mockResolvedValue({
    driveId: "own-space",
    emailAccount: { id: "mailbox-one" },
    driveConfig: {},
    fetchFn: vi.fn(),
  } as never);
  vi.mocked(resolveDriveSpace).mockImplementation(
    async ({ emailAccountId, spaceId }) =>
      ({
        driveId: spaceId,
        emailAccount: { id: emailAccountId },
        driveConfig: { userId: "drive-person" },
        fetchFn: vi.fn(),
      }) as never,
  );
  vi.mocked(pdsCall).mockResolvedValue({ used_size: 10, total_size: 100 });
  vi.mocked(listTeamSpaces).mockResolvedValue([]);
});

describe("Raven Drive spaces", () => {
  it("lists team spaces from every mailbox once with usage and sharing capability", async () => {
    vi.mocked(listTeamSpaces).mockImplementation(async (account) =>
      account === "mailbox-one"
        ? [
            {
              id: "team-space",
              name: "Team",
              teamId: "team-one",
              organizationId: "org-one",
              kind: "team",
              totalBytes: 100,
            },
          ]
        : [
            {
              id: "team-space",
              name: "Team",
              teamId: "team-one",
              organizationId: "org-one",
              kind: "team",
              totalBytes: 100,
            },
          ],
    );
    const result = await listRavenDriveSpaces({
      userId: "person-one",
      emailAccountId: "mailbox-one",
      logger,
    });
    expect(result.spaces.map((space) => space.id)).toEqual([
      "own-space",
      "team-space",
    ]);
    expect(result.spaces[1]).toMatchObject({
      emailAccountId: "mailbox-one",
      usedBytes: 10,
      totalBytes: 100,
      canShare: true,
      organizationId: "org-one",
    });
  });

  it("keeps working spaces available when another team cannot be loaded", async () => {
    vi.mocked(listTeamSpaces).mockResolvedValue([
      {
        id: "broken-space",
        name: "Broken",
        teamId: "team-broken",
        organizationId: "org-one",
        kind: "team",
        totalBytes: 100,
      },
      {
        id: "working-space",
        name: "Working",
        teamId: "team-working",
        organizationId: "org-one",
        kind: "team",
        totalBytes: 100,
      },
    ]);
    vi.mocked(pdsCall).mockImplementation(async (_config, _path, body) => {
      if ((body as { drive_id?: string }).drive_id === "broken-space")
        throw new Error("made-up provider failure");
      return { used_size: 10, total_size: 100 };
    });
    const result = await listRavenDriveSpaces({
      userId: "person-one",
      emailAccountId: "mailbox-one",
      logger,
    });
    expect(
      result.spaces.map(({ id, unavailable }) => ({ id, unavailable })),
    ).toEqual([
      { id: "own-space", unavailable: undefined },
      { id: "broken-space", unavailable: true },
      { id: "working-space", unavailable: undefined },
    ]);
  });

  it("hides every drive entry when the personal switch is off", async () => {
    vi.mocked(getPersonalRavenDriveAvailability).mockResolvedValue({
      ready: false,
      reason: "off",
    });
    await expect(
      listRavenDriveSpaces({
        userId: "person-one",
        emailAccountId: "mailbox-one",
        logger,
      }),
    ).resolves.toEqual({ spaces: [], availability: "off" });
    expect(listTeamSpaces).not.toHaveBeenCalled();
  });

  it("reports setup and unavailable states without resolving or creating a drive", async () => {
    vi.mocked(getPersonalRavenDriveAvailability).mockResolvedValue({
      ready: false,
      reason: "not_linked",
    });
    vi.mocked(listTeamSpaces).mockResolvedValue([]);
    expect(
      await listRavenDriveSpaces({
        userId: "person-one",
        emailAccountId: "mailbox-one",
        logger,
      }),
    ).toEqual({ spaces: [], availability: "not_linked" });
    expect(ownDrive).not.toHaveBeenCalled();
    expect(pdsCall).not.toHaveBeenCalled();
  });
});
