import { resolveTeamSpaceConfig } from "@/utils/mcp/team-spaces";
import { z } from "zod";
import { EMAIL_ATTACHMENT_LIMITS } from "@inboxzero/email-editor/core";
import { createEmailProvider } from "@/utils/email/provider";
import { resolveMcpEmailAccount } from "@/utils/mcp/account-selection";
import { mcpAccountSelectorShape } from "@/utils/mcp/email-tools";
import {
  attachToDraftInputShape,
  countSources,
  loadAttachmentSource,
  sourceFileName,
  sourceMimeType,
} from "@/utils/mcp/attach-draft";
import {
  PDS_MAX_FILE_BYTES,
  createPdsShareLink,
  ensureUserSpace,
  getPdsConfig,
  pdsCall,
  uploadToPds,
  type PdsConfig,
} from "@/utils/mcp/pds";
import type { Logger } from "@/utils/logger";
import prisma from "@/utils/prisma";
import {
  assertDriveLinkActive,
  checkDriveAccountMatch,
} from "@/utils/mcp/drive-link";

const { fromMessageId, attachmentId, url, contentBase64, filename, mimeType } =
  attachToDraftInputShape;

function readDays(value: string | undefined, fallback: number) {
  const parsed = Number.parseInt(value ?? "", 10);
  return Number.isInteger(parsed) && parsed >= 1 && parsed <= 90
    ? parsed
    : fallback;
}

/** Same expiry for everyone: a default, and a cap nobody can raise per call. */
export function getShareExpiry(
  requested?: number,
  env: Record<string, string | undefined> = process.env,
) {
  const maxDays = readDays(env.PDS_SHARE_MAX_DAYS, 30);
  const defaultDays = Math.min(
    readDays(env.PDS_SHARE_DEFAULT_DAYS, 7),
    maxDays,
  );
  return Math.min(requested ?? defaultDays, maxDays);
}

/**
 * The shared drive key belongs to one person's space. Only the mailboxes listed
 * in PDS_API_KEY_OWNER_EMAILS may use it; everyone else needs a space of their
 * own and gets a clear message until it is set up.
 */
export function canUseSharedDriveKey(
  email: string | undefined,
  env: Record<string, string | undefined> = process.env,
) {
  const allowed = (env.PDS_API_KEY_OWNER_EMAILS ?? "")
    .split(",")
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean);
  return !!email && allowed.includes(email.trim().toLowerCase());
}

/**
 * The drive settings for one mailbox, and only that person's space. Listed
 * mailboxes use the shared key (their own space); everyone else gets their own
 * personal space, found or created at the standard quota, by email.
 */
export async function resolveUserDriveConfig({
  config,
  userId,
  email,
  fetchFn,
  createSpace = true,
}: {
  config: PdsConfig;
  userId: string;
  email: string;
  fetchFn?: typeof fetch;
  createSpace?: boolean;
}): Promise<PdsConfig> {
  await assertDriveLinkActive(userId);
  const person = await prisma.user.findUnique({
    where: { id: userId },
    select: { pdsUserId: true, ravenDriveEnabled: true },
  });
  if (person && !person.ravenDriveEnabled)
    throw new Error(
      "Raven Drive is turned off for this person. It can be turned on in settings.",
    );
  if (config.apiKey && canUseSharedDriveKey(email))
    return { ...config, accessKeyId: undefined, accessKeySecret: undefined };
  if (!config.accessKeyId || !config.accessKeySecret)
    throw new Error(
      "Your own Raven Drive space is not set up yet, so files cannot be saved to Raven Drive for this mailbox.",
    );
  if (!createSpace) {
    if (person && !person.pdsUserId)
      throw new Error("Raven Drive is being set up.");
    const drives = await pdsCall<{ items?: { drive_id: string }[] }>(
      config,
      "/v2/drive/list",
      { owner: person?.pdsUserId, owner_type: "user", limit: 10 },
      fetchFn ?? fetch,
    );
    const driveId = drives.items?.[0]?.drive_id;
    if (!driveId) throw new Error("Raven Drive is being set up.");
    return {
      ...config,
      apiKey: undefined,
      driveId,
      userId: person?.pdsUserId ?? undefined,
    };
  }
  const space = await ensureUserSpace({
    config,
    email,
    storedUserId: person?.pdsUserId,
    canMatchByAddress: async (pdsUserId) =>
      (await checkDriveAccountMatch({ userId, email, pdsUserId })).ok,
    fetchFn,
  });
  if (!person?.pdsUserId) await storeDriveUserId(userId, space.userId);
  return {
    ...config,
    apiKey: undefined,
    driveId: space.driveId,
    userId: space.userId,
  };
}

async function storeDriveUserId(userId: string, pdsUserId: string) {
  const holder = await prisma.user.findFirst({
    where: { pdsUserId, id: { not: userId } },
    select: { id: true },
  });
  if (holder)
    throw new Error(
      "No Raven Drive account was found for this person. Ask an admin to add this person to Raven Drive.",
    );
  await prisma.user.update({ where: { id: userId }, data: { pdsUserId } });
}

export const saveToDriveInputShape = {
  ...mcpAccountSelectorShape,
  fromMessageId,
  attachmentId,
  url,
  contentBase64,
  filename,
  mimeType,
  spaceId: z
    .string()
    .trim()
    .min(1)
    .max(128)
    .optional()
    .describe(
      "Team space ID from list_drive_spaces. Leave out to save to your own drive space.",
    ),
  folderId: z
    .string()
    .trim()
    .min(1)
    .max(128)
    .optional()
    .describe(
      "Drive folder ID to save into. Defaults to the configured folder.",
    ),
  createLink: z
    .boolean()
    .optional()
    .describe(
      "Also create a share link. Defaults to false, except a file too large to attach to an email, which gets one.",
    ),
  expiresInDays: z
    .number()
    .int()
    .min(1)
    .max(90)
    .optional()
    .describe(
      "Days the share link works. Optional; the server default is used when omitted and its maximum is never exceeded.",
    ),
  linkPassword: z
    .string()
    .trim()
    .min(4)
    .max(64)
    .regex(/^[\x20-\x7e]+$/u)
    .optional()
    .describe("Optional password for the share link."),
};

export async function saveToDriveForMcp({
  userId,
  fromMessageId,
  attachmentId,
  url,
  contentBase64,
  filename,
  mimeType,
  spaceId,
  folderId,
  createLink,
  expiresInDays,
  linkPassword,
  emailAccountId,
  emailAddress,
  logger,
  fetchFn,
}: {
  userId: string;
  fromMessageId?: string;
  attachmentId?: string;
  url?: string;
  contentBase64?: string;
  filename?: string;
  mimeType?: string;
  spaceId?: string;
  folderId?: string;
  createLink?: boolean;
  expiresInDays?: number;
  linkPassword?: string;
  emailAccountId?: string;
  emailAddress?: string;
  logger: Logger;
  fetchFn?: typeof fetch;
}) {
  const config = getPdsConfig();
  if (!config)
    throw new Error(
      "Raven Drive is not set up on this server (PDS_DOMAIN_ID plus PDS_API_KEY or the AccessKey settings are missing).",
    );

  if (
    countSources({ fromMessageId, attachmentId, url, contentBase64 }).length !==
    1
  )
    throw new Error(
      "Give exactly one source: fromMessageId with attachmentId, url, or contentBase64 with filename.",
    );

  const emailAccount = await resolveMcpEmailAccount({
    userId,
    emailAccountId,
    emailAddress,
  });
  const teamConfig = spaceId
    ? await resolveTeamSpaceConfig({
        userId,
        emailAccountId: emailAccount.id,
        spaceId,
      })
    : null;
  if (spaceId && !teamConfig)
    throw new Error(
      "That space is not one of your team spaces. Use list_drive_spaces to see the spaces you can use.",
    );
  const driveConfig =
    teamConfig ??
    (await resolveUserDriveConfig({
      config,
      userId,
      email: emailAccount.email,
      fetchFn,
    }));
  const provider = await createEmailProvider({
    emailAccountId: emailAccount.id,
    provider: emailAccount.provider,
    logger,
  });

  const source = await loadAttachmentSource({
    provider,
    fromMessageId,
    attachmentId,
    url,
    contentBase64,
    filename,
    maxBytes: PDS_MAX_FILE_BYTES,
  });

  const file = await uploadToPds({
    config: driveConfig,
    name: sourceFileName(source, filename),
    content: source.content,
    mimeType: sourceMimeType(source, mimeType),
    parentFileId: folderId,
    fetchFn,
  });

  const needsLink =
    !!createLink ||
    source.content.length > EMAIL_ATTACHMENT_LIMITS.maxFileBytes;
  const link = needsLink
    ? await createPdsShareLink({
        config: driveConfig,
        fileId: file.fileId,
        driveId: file.driveId,
        expiresInDays: getShareExpiry(expiresInDays),
        password: linkPassword,
        fetchFn,
      })
    : undefined;

  logger.info("Saved file to drive", { size: file.size, linked: !!link });

  return { emailAccount, file, link };
}
