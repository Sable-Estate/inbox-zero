import { createHash } from "node:crypto";
import { getEngineConfig } from "@/utils/engine/config";
import {
  EngineHttpError,
  listWorkflowVersions,
  readWorkflowFile,
} from "@/utils/engine/client";
import { getSubject } from "@/utils/engine/tags/apply";
import type {
  Workflow,
  WorkflowFile,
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
import {
  acquireOwnedLock,
  clearOwnedLock,
  holdsOwnedLock,
} from "@/utils/redis/owned-lock";

/**
 * A readable copy of each of the person's own workflows in the "Workflows"
 * folder of their own Raven Drive space. The copy's file name ends with the
 * first 12 hexadecimal characters of the sha256 of the whole workflow id in brackets; that code is the only
 * thing that finds the copies of one workflow, so nothing is stored anywhere
 * else. Only files carrying the code are ever touched. Nothing here provisions
 * a drive or makes a share link, and a failure is only logged, as a code.
 */

const FOLDER_NAME = "Workflows";
const MAX_FILE_NAME = 255; // bytes in UTF-8
const PAGE_SIZE = 100;
const MARKER_REPEATED = "marker_repeated";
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
    withDrive(input, logger, async (drive, holdsLock) => {
      const written = await writeCopy(input, drive, holdsLock, logger);
      logger.info("Workflow copy done", { code: written });
    }),
  );
}

// After a delete nothing else will clean up, so a removal that lost its lock
// is tried once more.
export async function trashWorkflowCopy(input: CopyInput) {
  const logger = input.logger ?? defaultLogger;
  for (let attempt = 0; attempt < 2; attempt++) {
    let complete = true;
    await guarded(logger, () =>
      withDrive(input, logger, async (_drive, holdsLock) => {
        const folderId = await findFolder(input, logger);
        if (!folderId) return;
        const copies = await listCopies(input, folderId, logger);
        const done = await trashWhileLocked(input, copies, holdsLock, logger);
        complete = done.complete;
        logger.info("Workflow copy trashed", { count: done.trashed });
      }),
    );
    if (complete) return;
  }
}

// True when a copy of this workflow is in this person's own Workflows folder.
// When the drive can't be read the answer is true, so a clean-up still runs.
export async function hasWorkflowCopy(input: CopyInput) {
  const logger = input.logger ?? defaultLogger;
  let found = false;
  let answered = false;
  await guarded(logger, () =>
    withDrive(input, logger, async () => {
      answered = true;
      const folderId = await findFolder(input, logger);
      if (!folderId) return;
      found = (await listCopies(input, folderId, logger)).length > 0;
    }),
  );
  return found || !answered;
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

async function writeCopy(
  input: CopyInput,
  drive: Drive,
  holdsLock: () => Promise<boolean>,
  logger: Logger,
) {
  const config = getEngineConfig();
  if (!config) return "engine_off";
  const subject = await getSubject(input.userId);
  if (!subject) return "no_person";

  let file: WorkflowFile;
  let versions: Workflow[];
  try {
    file = await readWorkflowFile(subject, input.workflowId);
    versions = (await listWorkflowVersions(subject, input.workflowId)).versions;
  } catch (error) {
    if (error instanceof EngineHttpError && error.status === 404)
      return "not_owner";
    throw error;
  }
  // A save between the two reads makes the file's version the one to copy.
  const workflow = versions.find((v) => v.version === file.version);
  if (!workflow) return "no_versions";

  const folderId =
    (await findFolder(input, logger)) ?? (await makeFolder(input, logger));
  const copies = await listCopies(input, folderId, logger);
  // The highest version wins: an older job never replaces a newer copy, and
  // older copies still go.
  const newest = Math.max(0, ...copies.map((copy) => copy.version));
  if (newest >= file.version) {
    await trashWhileLocked(
      input,
      copies.filter((copy) => copy.version < newest),
      holdsLock,
      logger,
    );
    return "up_to_date";
  }

  if (!(await holdsLock())) {
    logger.warn("Workflow copy left for the next save", { code: "lock_lost" });
    return "lock_lost";
  }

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
  await trashWhileLocked(input, copies, holdsLock, logger);
  return "written";
}

async function withDrive(
  input: CopyInput,
  logger: Logger,
  work: (drive: Drive, holdsLock: () => Promise<boolean>) => Promise<void>,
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
    await work(drive, () => stillHolds(key, lockToken));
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
  const { status, code } = (error ?? {}) as {
    status?: unknown;
    code?: unknown;
  };
  if (code === MARKER_REPEATED) return MARKER_REPEATED;
  if (error instanceof EngineHttpError) return `engine_${error.status}`;
  if (typeof status === "number") return `drive_${status}`;
  return "copy_failed";
}

async function findFolder(
  input: CopyInput,
  logger: Logger,
): Promise<string | null> {
  for await (const item of eachItem(input, "root", logger)) {
    if (item.kind === "folder" && item.name === FOLDER_NAME) return item.id;
  }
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
  for await (const item of eachItem(input, folderId, logger)) {
    const found = item.kind === "file" ? pattern.exec(item.name ?? "") : null;
    if (found) copies.push({ id: item.id, version: Number(found[1]) });
  }
  return copies;
}

async function* eachItem(input: CopyInput, folderId: string, logger: Logger) {
  const seen = new Set<string>();
  let marker: string | undefined;
  do {
    const page = await listPage(input, folderId, marker, logger);
    yield* page.items;
    // An empty page is the end, whatever next marker it names.
    if (!page.items.length) return;
    marker = page.nextMarker || undefined;
    if (marker && seen.has(marker))
      throw Object.assign(new Error("marker"), { code: MARKER_REPEATED });
    if (marker) seen.add(marker);
  } while (marker);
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

// A job that lost its lock stops: the next save cleans up.
async function trashWhileLocked(
  input: CopyInput,
  copies: Copy[],
  holdsLock: () => Promise<boolean>,
  logger: Logger,
) {
  let trashed = 0;
  for (const copy of copies) {
    if (!(await holdsLock())) {
      logger.warn("Workflow copy left for the next save", {
        code: "lock_lost",
      });
      return { trashed, complete: false };
    }
    await trash(input, copy.id, logger);
    trashed++;
  }
  return { trashed, complete: true };
}

async function stillHolds(key: string, lockToken: string | undefined) {
  if (!lockToken) return true;
  // A lock that can't be read can't be shown to be its own: the job stops.
  return holdsOwnedLock({ key, lockToken }).catch(() => false);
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

function copyContent(workflow: Workflow, fileText: string) {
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
  const room = MAX_FILE_NAME - Buffer.byteLength(suffix);
  let kept = "";
  let bytes = 0;
  for (const character of clean) {
    bytes += Buffer.byteLength(character);
    if (bytes > room) break;
    kept += character;
  }
  return `${kept.trimEnd()}${suffix}`;
}

function codeOf(workflowId: string) {
  return createHash("sha256").update(workflowId).digest("hex").slice(0, 12);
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
