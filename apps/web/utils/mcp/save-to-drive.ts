import { resolveTeamSpaceConfig } from "@/utils/mcp/team-spaces";
import { provisionDriveForUser } from "@/utils/mcp/drive-provisioning";
import {
  assertRavenDriveEnabled,
  DRIVE_NOT_LINKED_MESSAGE,
  DRIVE_LINK_ENDED_MESSAGE,
  DRIVE_OFF_MESSAGE,
  DRIVE_SAVE_FAILED_MESSAGE,
  DRIVE_SETUP_MESSAGE,
  getRavenDriveStatus,
  getUnlinkedDriveMessage,
} from "@/utils/mcp/drive-access";
import { z } from "zod";
import { EMAIL_ATTACHMENT_LIMITS } from "@inboxzero/email-editor/core";
import { createMcpEmailProvider } from "@/utils/mcp/mailbox-budget";
import { createSentFileLink } from "@/utils/email/sent-file-link/sent-file-link.server";
import { resolveMcpEmailAccount } from "@/utils/mcp/account-selection";
import { mcpAccountSelectorShape } from "@/utils/mcp/email-tools";
import {
  attachToDraftInputShape,
  countSources,
  loadAttachmentSource,
  openUrlPartSource,
  sourceFileName,
  sourceMimeType,
} from "@/utils/mcp/attach-draft";
import {
  PDS_MAX_FILE_BYTES,
  createPdsShareLink,
  getPdsConfig,
  pdsCall,
  uploadToPds,
  type PdsConfig,
} from "@/utils/mcp/pds";
import type { Logger } from "@/utils/logger";
import prisma from "@/utils/prisma";
import { recordDriveShare } from "@/utils/mcp/share-recovery";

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
 * Resolve an existing personal space. Provisioning is deliberately left to its
 * single job so using a drive tool never creates an account or space.
 */
export async function resolveUserDriveConfig({
  config,
  userId,
  email,
  fetchFn,
}: {
  config: PdsConfig;
  userId: string;
  email: string;
  fetchFn?: typeof fetch;
  createSpace?: boolean;
}): Promise<PdsConfig> {
  await assertRavenDriveEnabled(userId);
  const person = await prisma.user.findUnique({
    where: { id: userId },
    select: { pdsUserId: true },
  });
  if (config.apiKey && canUseSharedDriveKey(email))
    return { ...config, accessKeyId: undefined, accessKeySecret: undefined };
  if (!config.accessKeyId || !config.accessKeySecret)
    throw new Error(
      "Your own Raven Drive space is not set up yet, so files cannot be saved to Raven Drive for this mailbox.",
    );
  if (!person?.pdsUserId) {
    const status = await getRavenDriveStatus(userId);
    throw new Error(
      status === "off" || status === "ready"
        ? DRIVE_NOT_LINKED_MESSAGE
        : getUnlinkedDriveMessage(status),
    );
  }
  const drives = await pdsCall<{ items?: { drive_id: string }[] }>(
    { ...config, apiKey: undefined },
    "/v2/drive/list",
    { owner: person.pdsUserId, owner_type: "user", limit: 10 },
    fetchFn ?? fetch,
  );
  const driveId = drives.items?.[0]?.drive_id;
  if (!driveId) throw new Error(DRIVE_NOT_LINKED_MESSAGE);
  return {
    ...config,
    apiKey: undefined,
    driveId,
    userId: person.pdsUserId,
  };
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
      "Also create an expiring share link. Defaults to false at any size; pass true when a file too large to attach will be sent in an email.",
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
  await assertRavenDriveEnabled(userId);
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
    (await resolveReadyDriveConfig({
      config,
      userId,
      email: emailAccount.email,
      fetchFn,
      logger,
    }));
  // A link is read and uploaded one part at a time (outcome 7: it never sits
  // whole in memory); an email attachment or inline content is small enough
  // that the mail provider's own buffer is used as is.
  let resolvedName: string;
  let resolvedMimeType: string;
  let resolvedSize: number;
  let content: Buffer | Awaited<ReturnType<typeof openUrlPartSource>>;

  if (url) {
    const streamed = await openUrlPartSource(url, PDS_MAX_FILE_BYTES);
    content = streamed;
    resolvedName = sourceFileName(streamed, filename);
    resolvedMimeType = sourceMimeType(streamed, mimeType);
    resolvedSize = streamed.size;
  } else {
    const provider = await createMcpEmailProvider({
      emailAccountId: emailAccount.id,
      provider: emailAccount.provider,
      logger,
    });
    const source = await loadAttachmentSource({
      provider,
      fromMessageId,
      attachmentId,
      contentBase64,
      filename,
      maxBytes: PDS_MAX_FILE_BYTES,
    });
    content = source.content;
    resolvedName = sourceFileName(source, filename);
    resolvedMimeType = sourceMimeType(source, mimeType);
    resolvedSize = source.content.length;
  }

  const file = await uploadToPds({
    config: driveConfig,
    name: resolvedName,
    content,
    mimeType: resolvedMimeType,
    parentFileId: folderId,
    personKey: userId,
    fetchFn,
    logger,
  });

  const needsLink = createLink === true;
  // outcome 3: a link failure must not fail the save — the file is already
  // there. A repeat call only reattempts the link, since outcome 2's dedup
  // returns the same file instead of uploading it again.
  let link: Awaited<ReturnType<typeof createPdsShareLink>> | undefined;
  let linkError: string | undefined;
  if (needsLink) {
    try {
      if (spaceId && !driveConfig.userId)
        throw new Error("Sharing needs your Raven Drive user to be set up.");
      const providerLink = await createPdsShareLink({
        config: driveConfig,
        fileId: file.fileId,
        driveId: file.driveId,
        expiresInDays: getShareExpiry(expiresInDays),
        password: linkPassword,
        fetchFn,
      });
      await recordDriveShare({
        config: driveConfig,
        driveId: file.driveId,
        itemId: file.fileId,
        shareId: providerLink.shareId,
        expiresAt: providerLink.expiresAt,
        userId,
        fetchFn: fetchFn ?? fetch,
        logger,
      });
      link = {
        ...providerLink,
        url: await createSentFileLink({
          userId,
          emailAccountId: emailAccount.id,
          shareId: providerLink.shareId,
          providerUrl: providerLink.url,
          logger,
        }),
      };
    } catch (err) {
      logger.warn("Could not create a share link for a saved file", {
        errorName: err instanceof Error ? err.name : typeof err,
        status:
          err instanceof Error
            ? (err as { status?: number }).status
            : undefined,
      });
      linkError =
        "The file was saved, but the share link could not be created. Call save_to_drive again with the same details to create just the link.";
    }
  }

  const note =
    !needsLink && resolvedSize > EMAIL_ATTACHMENT_LIMITS.maxFileBytes
      ? "The file was saved, but it is too large to attach to an email. Call save_to_drive again with the same details and createLink true to get a share link."
      : undefined;

  logger.info("Saved file to drive", { size: file.size, linked: !!link });

  return { emailAccount, file, link, linkError, note };
}

async function resolveReadyDriveConfig({
  config,
  userId,
  email,
  fetchFn,
  logger,
}: {
  config: PdsConfig;
  userId: string;
  email: string;
  fetchFn?: typeof fetch;
  logger: Logger;
}) {
  if (
    (await getRavenDriveStatus(userId)) === "ready" ||
    (config.apiKey && canUseSharedDriveKey(email))
  )
    return resolveUserDriveConfig({ config, userId, email, fetchFn });

  let result = await provisionDriveForUser({ userId, fetchFn, logger });
  if (result.status === "already-provisioning") {
    // Another process holds the claim, perhaps the sweep's link-only attempt.
    const settled = await waitForClaimToEnd(userId);
    if (settled === "ready")
      return resolveUserDriveConfig({ config, userId, email, fetchFn });
    if (settled === "running") throw new Error(DRIVE_SETUP_MESSAGE);
    if (settled === "off") throw new Error(DRIVE_OFF_MESSAGE);
    if (settled === "link-ended") throw new Error(DRIVE_LINK_ENDED_MESSAGE);
    result =
      settled === "not-linked"
        ? await provisionDriveForUser({ userId, fetchFn, logger })
        : { status: "failed" };
  }
  if (result.status === "ready")
    return resolveUserDriveConfig({ config, userId, email, fetchFn });
  if (result.status === "disabled") throw new Error(DRIVE_OFF_MESSAGE);
  throw new Error(DRIVE_SAVE_FAILED_MESSAGE);
}

async function waitForClaimToEnd(userId: string) {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const status = await getRavenDriveStatus(userId);
    if (status !== "setting-up") return status;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  return "running" as const;
}
