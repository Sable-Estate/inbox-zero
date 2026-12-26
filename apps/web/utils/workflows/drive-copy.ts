import { getEngineConfig } from "@/utils/engine/config";
import {
  EngineHttpError,
  listWorkflowVersions,
  readWorkflowFile,
} from "@/utils/engine/client";
import { getSubject } from "@/utils/engine/tags/apply";
import type {
  EngineWorkflow,
  WorkflowTrigger,
} from "@/utils/engine/workflow-types";
import { createScopedLogger, type Logger } from "@/utils/logger";
import { resolveMcpEmailAccount } from "@/utils/mcp/account-selection";
import {
  createDriveFolderForMcp,
  deleteDriveItemForMcp,
  getPersonalRavenDriveAvailability,
  listDriveFilesForMcp,
  ownDrive,
} from "@/utils/mcp/drive-folders";
import { uploadToPds } from "@/utils/mcp/pds";
import { acquireOwnedLock, clearOwnedLock } from "@/utils/redis/owned-lock";

/**
 * A readable copy of each of the person's own workflows in the "Workflows"
 * folder of their own Raven Drive space. The copy's file name ends with the
 * first 8 characters of the workflow id in brackets; that code is the only
 * thing that finds the copies of one workflow, so nothing is stored anywhere
 * else. Only files carrying the code are ever touched. Nothing here provisions
 * a drive or makes a share link, and a failure is only logged, as a code.
 */

const FOLDER_NAME = "Workflows";
const MAX_FILE_NAME = 255;
const PAGE_SIZE = 100;
const LOCK_TTL_SECONDS = 120;
const LOCK_WAIT_STEP_MS = 1000;
const LOCK_WAIT_LIMIT_MS = 30_000;
const DAY_NAMES = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
];

const defaultLogger = createScopedLogger("workflow-drive-copy");

type CopyInput = {
  userId: string;
  emailAccountId: string;
  workflowId: string;
  fetchFn?: typeof fetch;
  sleepFn?: (ms: number) => Promise<void>;
  logger?: Logger;
};

type Copy = { id: string; version: number };

export async function copyWorkflowToDrive(input: CopyInput) {
  const logger = input.logger ?? defaultLogger;
  await guarded(logger, () =>
    withDrive(input, logger, async (drive) => {
      const written = await writeCopy(input, drive, logger);
      logger.info("Workflow copy done", { code: written });
    }),
  );
}

export async function trashWorkflowCopy(input: CopyInput) {
  const logger = input.logger ?? defaultLogger;
  await guarded(logger, () =>
    withDrive(input, logger, async (drive) => {
      const folderId = await findFolder(input, logger);
      if (!folderId) return;
      const copies = await listCopies(input, folderId, logger);
      for (const copy of copies) await trash(input, copy.id, logger);
      logger.info("Workflow copy trashed", { count: copies.length });
    }),
  );
}

export function describeWorkflowStart(trigger: WorkflowTrigger) {
  if (trigger.type === "hand") return "Starts when you ask for it.";
  if (trigger.type === "schedule") {
    const days = trigger.days.map((day) => DAY_NAMES[day]).join(", ");
    return `Starts every ${days} at ${trigger.time} (${trigger.time_zone}).`;
  }
  const { match } = trigger;
  const filters = [
    match.sources?.length ? `from ${match.sources.join(" or ")}` : "",
    match.people?.length ? `from ${match.people.join(" or ")}` : "",
    match.words?.length
      ? `with all of the words ${match.words.join(", ")}`
      : "",
    match.tags?.length ? "with all of its tags" : "",
  ].filter(Boolean);
  return filters.length
    ? `Starts when a new item arrives ${filters.join(", ")}.`
    : "Starts when any new item arrives.";
}

type Drive = Awaited<ReturnType<typeof ownDrive>>;

async function writeCopy(input: CopyInput, drive: Drive, logger: Logger) {
  const config = getEngineConfig();
  if (!config) return "engine_off";
  const subject = await getSubject(input.userId);
  if (!subject) return "no_person";

  let versions: EngineWorkflow[];
  try {
    versions = (await listWorkflowVersions(subject, input.workflowId)).versions;
  } catch (error) {
    if (error instanceof EngineHttpError && error.status === 404)
      return "not_owner";
    throw error;
  }
  const file = await readWorkflowFile(subject, input.workflowId);
  const workflow =
    versions.find((v) => v.version === file.version) ??
    [...versions].sort((a, b) => b.version - a.version)[0];
  if (!workflow) return "no_versions";

  const folderId =
    (await findFolder(input, logger)) ?? (await makeFolder(input, logger));
  const copies = await listCopies(input, folderId, logger);
  // The highest version wins: an older job never replaces a newer copy.
  if (copies.some((copy) => copy.version >= file.version)) return "up_to_date";

  await uploadToPds({
    config: drive.driveConfig,
    name: copyFileName(file.name, file.version, input.workflowId),
    content: Buffer.from(copyContent(workflow, file.text), "utf8"),
    mimeType: "text/markdown",
    parentFileId: folderId,
    personKey: input.userId,
    fetchFn: drive.fetchFn,
    logger,
    sleepFn: input.sleepFn,
  });
  for (const copy of copies) await trash(input, copy.id, logger);
  return "written";
}

async function withDrive(
  input: CopyInput,
  logger: Logger,
  work: (drive: Drive) => Promise<void>,
) {
  const account = await resolveMcpEmailAccount({
    userId: input.userId,
    emailAccountId: input.emailAccountId,
  });
  const availability = await getPersonalRavenDriveAvailability({
    userId: input.userId,
    email: account.email,
  });
  if (!availability.ready) {
    logger.info("Workflow copy skipped", {
      code: `drive_${availability.reason}`,
    });
    return;
  }

  const sleep = input.sleepFn ?? defaultSleep;
  const key = `workflow-drive-copy:${input.userId}`;
  let lockToken: string | undefined;
  for (let waited = 0; ; waited += LOCK_WAIT_STEP_MS) {
    try {
      lockToken =
        (await acquireOwnedLock({
          key,
          processingTtlSeconds: LOCK_TTL_SECONDS,
        })) ?? undefined;
    } catch {
      // Without Redis the job goes on without the lock.
      break;
    }
    if (lockToken) break;
    if (waited >= LOCK_WAIT_LIMIT_MS) {
      logger.warn("Workflow copy left for the next save", {
        code: "drive_busy",
      });
      return;
    }
    await sleep(LOCK_WAIT_STEP_MS);
  }

  try {
    const drive = await ownDrive({
      userId: input.userId,
      emailAccountId: input.emailAccountId,
      fetchFn: input.fetchFn,
    });
    await work(drive);
  } finally {
    await clearOwnedLock({ key, lockToken }).catch(() => false);
  }
}

async function guarded(logger: Logger, run: () => Promise<void>) {
  try {
    await run();
  } catch (error) {
    // Only a code is logged: messages can carry names or file names.
    logger.warn("Workflow copy not written", { code: failureCode(error) });
  }
}

function failureCode(error: unknown) {
  const status = (error as { status?: unknown } | null)?.status;
  if (error instanceof EngineHttpError) return `engine_${error.status}`;
  if (typeof status === "number") return `drive_${status}`;
  return "copy_failed";
}

async function findFolder(
  input: CopyInput,
  logger: Logger,
): Promise<string | null> {
  let marker: string | undefined;
  do {
    const page = await listPage(input, "root", marker, logger);
    const folder = page.items.find(
      (item) => item.kind === "folder" && item.name === FOLDER_NAME,
    );
    if (folder) return folder.id;
    marker = page.nextMarker;
  } while (marker);
  return null;
}

async function makeFolder(input: CopyInput, logger: Logger) {
  const { folder } = await createDriveFolderForMcp({
    userId: input.userId,
    emailAccountId: input.emailAccountId,
    fetchFn: input.fetchFn,
    name: FOLDER_NAME,
    logger,
  });
  return folder.id;
}

async function listCopies(
  input: CopyInput,
  folderId: string,
  logger: Logger,
): Promise<Copy[]> {
  const pattern = new RegExp(
    `, version (\\d+) \\(${escapeRegExp(codeOf(input.workflowId))}\\)\\.md$`,
  );
  const copies: Copy[] = [];
  let marker: string | undefined;
  do {
    const page = await listPage(input, folderId, marker, logger);
    for (const item of page.items) {
      const found = item.kind === "file" ? pattern.exec(item.name ?? "") : null;
      if (found) copies.push({ id: item.id, version: Number(found[1]) });
    }
    marker = page.nextMarker;
  } while (marker);
  return copies;
}

async function listPage(
  input: CopyInput,
  folderId: string,
  marker: string | undefined,
  logger: Logger,
) {
  const result = await listDriveFilesForMcp({
    userId: input.userId,
    emailAccountId: input.emailAccountId,
    fetchFn: input.fetchFn,
    folderId,
    limit: PAGE_SIZE,
    marker,
    logger,
  });
  // The drive says it is off or being set up instead of listing.
  if ("message" in result) throw Object.assign(new Error("off"), { status: 0 });
  return result;
}

async function trash(input: CopyInput, itemId: string, logger: Logger) {
  await deleteDriveItemForMcp({
    userId: input.userId,
    emailAccountId: input.emailAccountId,
    fetchFn: input.fetchFn,
    sleepFn: input.sleepFn,
    itemId,
    logger,
  });
}

function copyContent(workflow: EngineWorkflow, fileText: string) {
  const steps = workflow.steps.map((step, index) => {
    const to = step.to?.length ? ` To: ${step.to.join(", ")}.` : "";
    return `${index + 1}. ${step.instruction}${to}`;
  });
  return [
    `# ${workflow.name}`,
    "",
    describeWorkflowStart(workflow.trigger),
    "",
    "## Steps",
    "",
    ...steps,
    "",
    "Changes here don't change the workflow.",
    "",
    "---",
    "",
    fileText,
  ].join("\n");
}

function copyFileName(name: string, version: number, workflowId: string) {
  const suffix = `, version ${version} (${codeOf(workflowId)}).md`;
  const clean = blankUnsafe(name).trim() || "Workflow";
  let kept = "";
  for (const character of clean) {
    if (kept.length + character.length > MAX_FILE_NAME - suffix.length) break;
    kept += character;
  }
  return `${kept.trimEnd()}${suffix}`;
}

function codeOf(workflowId: string) {
  return blankUnsafe(workflowId.slice(0, 8));
}

function blankUnsafe(value: string) {
  return value.replace(/[\\/\p{Cc}]/gu, " ");
}

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function defaultSleep(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}
