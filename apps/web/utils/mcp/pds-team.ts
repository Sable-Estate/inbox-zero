import { pdsCall, type PdsConfig } from "@/utils/mcp/pds";

/**
 * Creates the Raven Drive group and group drive for one team, reusing whatever
 * already exists. Idempotent: an existing group id skips group creation and an
 * existing drive id skips drive creation. Never deletes or resizes anything.
 */
export async function ensureTeamSpace({
  config,
  team,
  quotaBytes,
  onGroupCreated,
  fetchFn = fetch,
}: {
  config: PdsConfig;
  team: {
    name: string;
    pdsGroupId?: string | null;
    pdsDriveId?: string | null;
  };
  quotaBytes: number;
  onGroupCreated?: (groupId: string) => Promise<void>;
  fetchFn?: typeof fetch;
}) {
  if (!config.accessKeyId || !config.accessKeySecret)
    throw new Error("The Raven Drive admin key is not set up.");
  if (!Number.isSafeInteger(quotaBytes) || quotaBytes <= 0)
    throw new Error("A team space needs an explicit size limit.");

  if (team.pdsGroupId && team.pdsDriveId)
    return {
      groupId: team.pdsGroupId,
      driveId: team.pdsDriveId,
      created: false,
    };

  const adminConfig = { ...config, apiKey: undefined };

  let groupId = team.pdsGroupId ?? undefined;
  if (!groupId) {
    const group = await pdsCall<{ group_id?: string }>(
      adminConfig,
      "/v2/group/create",
      { group_name: team.name.slice(0, 128) },
      fetchFn,
    );
    if (!group.group_id)
      throw new Error("Raven Drive did not create the team group.");
    groupId = group.group_id;
    await onGroupCreated?.(groupId);
  }

  const drive = await pdsCall<{ drive_id?: string }>(
    adminConfig,
    "/v2/drive/create",
    {
      drive_name: `${team.name} team space`.slice(0, 128),
      owner: groupId,
      owner_type: "group",
      drive_type: "normal",
      total_size: quotaBytes,
    },
    fetchFn,
  );
  if (!drive.drive_id)
    throw new Error("Raven Drive did not create the team space.");
  return { groupId, driveId: drive.drive_id, created: true };
}
