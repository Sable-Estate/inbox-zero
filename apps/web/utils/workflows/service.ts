import { EngineHttpError } from "@/utils/engine/client";
import {
  confirmWorkflow,
  deleteWorkflow,
  listWorkflowRuns,
  listWorkflows,
  listWorkflowVersions,
  readWorkflow,
  restoreWorkflow,
  saveWorkflow,
  shareWorkflow,
  switchWorkflow,
} from "@/utils/engine/client";
import { EngineOffError, getEngineConfig } from "@/utils/engine/config";
import type { EngineClaimSubject } from "@/utils/engine/claim";
import { getSubject } from "@/utils/engine/tags/apply";
import type { Workflow } from "@/utils/engine/workflow-types";
import { createScopedLogger } from "@/utils/logger";
import { WORKFLOW_APP, type WorkflowContent } from "@/utils/workflows/body";
import { joined } from "@/utils/workflows/joined";
import { listMailboxes } from "@/utils/workflows/people";
import {
  summarizeRun,
  toRunView,
  toView,
  type RunSummary,
  type WorkflowView,
} from "@/utils/workflows/view";

const logger = createScopedLogger("workflows");

export type Problem =
  | "off"
  | "setting_up"
  | "gone"
  | "changed"
  | "mailbox_missing"
  | "invalid"
  | "starting"
  | "not_started"
  | "unreachable";

export type Outcome<T> =
  // mailMayStillGo: the change is done, but a waiting letter could not be taken back.
  | { ok: true; value: T; mailMayStillGo?: true }
  | { ok: false; problem: Problem };

const LAST_RUN_CONCURRENCY = 5;

export function isEngineOn() {
  return getEngineConfig() !== null;
}

export async function loadWorkflows(
  userId: string,
): Promise<Outcome<{ workflows: WorkflowView[]; settingUp: boolean }>> {
  return guard(async () => {
    const subject = await getSubject(userId);
    if (!subject) return { workflows: [], settingUp: true };
    let answer: Awaited<ReturnType<typeof listWorkflows>>;
    try {
      answer = await listWorkflows(subject);
    } catch (error) {
      // The engine doesn't know this person yet: nothing to list.
      if (error instanceof EngineHttpError && error.code === "person_forbidden")
        return { workflows: [], settingUp: true };
      throw error;
    }
    const mailboxes = await listMailboxes(userId);
    logger.info("Listed workflows", { count: answer.count });
    const workflows = answer.workflows
      .map((workflow) => toView({ workflow, mine: null, mailboxes }))
      .sort((a, b) => a.name.localeCompare(b.name));
    return { workflows, settingUp: false };
  });
}

// One request for each workflow, a few at a time, so the list never waits.
export async function loadLastRuns(
  userId: string,
  ids: string[],
): Promise<
  Outcome<{ id: string; mine: boolean | null; last: RunSummary | null }[]>
> {
  return guard(async () => {
    const subject = await requireSubject(userId);
    const results: {
      id: string;
      mine: boolean | null;
      last: RunSummary | null;
    }[] = [];
    for (let start = 0; start < ids.length; start += LAST_RUN_CONCURRENCY) {
      const batch = ids.slice(start, start + LAST_RUN_CONCURRENCY);
      results.push(
        ...(await Promise.all(
          batch.map(async (id) => {
            const [runs, mine] = await Promise.all([
              listWorkflowRuns(subject, id).then(
                (page) => summarizeRun(page.runs[0]),
                () => null,
              ),
              isOwner(subject, id),
            ]);
            return { id, mine, last: runs };
          }),
        )),
      );
    }
    return results;
  });
}

export async function loadWorkflow(
  userId: string,
  id: string,
  openEmailAccountId?: string,
): Promise<
  Outcome<{ workflow: WorkflowView; canShare: boolean; canRun: boolean }>
> {
  return guard(async () => {
    const subject = await requireSubject(userId);
    const [workflow, mine, mailboxes] = await Promise.all([
      readWorkflow(subject, id),
      isOwner(subject, id),
      listMailboxes(userId, openEmailAccountId),
    ]);
    // Without knowing whose it is, nothing of it can be edited safely.
    if (mine === null) throw new WorkflowProblem("unreachable");
    return {
      workflow: toView({ workflow, mine, mailboxes }),
      canShare: !subject.orgId.startsWith("private-"),
      canRun: joined.runner,
    };
  });
}

export async function loadVersions(userId: string, id: string) {
  return guard(async () => {
    const subject = await requireSubject(userId);
    const [answer, mailboxes] = await Promise.all([
      listWorkflowVersions(subject, id),
      listMailboxes(userId),
    ]);
    return answer.versions.map((workflow) =>
      toView({ workflow, mine: true, mailboxes }),
    );
  });
}

export async function loadRuns(userId: string, id: string, before?: string) {
  return guard(async () => {
    const subject = await requireSubject(userId);
    const page = await listWorkflowRuns(subject, id, before);
    return { runs: page.runs.map(toRunView), before: page.before };
  });
}

export async function save({
  userId,
  id,
  from,
  content,
  requestId,
  confirm,
  openEmailAccountId,
}: {
  userId: string;
  id?: string;
  from?: number;
  content: WorkflowContent;
  requestId: string;
  confirm?: boolean;
  openEmailAccountId?: string;
}): Promise<Outcome<WorkflowView>> {
  return guard(async () => {
    const subject = await getSubject(userId);
    if (!subject) throw new WorkflowProblem("setting_up");
    const body = {
      ...content,
      app: WORKFLOW_APP,
      request_id: requestId,
      ...(confirm ? { confirm: true } : {}),
      ...(id ? { from } : {}),
    };
    const workflow = await saveWorkflow(subject, body, id);
    logger.info("Saved workflow", { version: workflow.version });
    return view(userId, workflow, true, openEmailAccountId);
  });
}

export async function restore({
  userId,
  id,
  version,
  from,
}: {
  userId: string;
  id: string;
  version: number;
  from: number;
}): Promise<Outcome<WorkflowView>> {
  return guard(async () => {
    const subject = await requireSubject(userId);
    const workflow = await afterLostAnswer(
      () => restoreWorkflow(subject, id, { version, from }),
      async () => {
        const [now, versions] = await Promise.all([
          readWorkflow(subject, id),
          listWorkflowVersions(subject, id),
        ]);
        const wanted = versions.versions.find((v) => v.version === version);
        const same =
          wanted !== undefined &&
          JSON.stringify([now.name, now.trigger, now.steps]) ===
            JSON.stringify([wanted.name, wanted.trigger, wanted.steps]);
        return now.version === from + 1 && same ? now : null;
      },
    );
    return view(userId, workflow, true);
  });
}

export async function switchOnOff({
  userId,
  id,
  on,
}: {
  userId: string;
  id: string;
  on: boolean;
}): Promise<Outcome<WorkflowView>> {
  return guard(async () => {
    const subject = await requireSubject(userId);
    const workflow = await afterLostAnswer(
      () => switchWorkflow(subject, id, on),
      async () => {
        const now = await readWorkflow(subject, id);
        return (now.state !== "off") === on ? now : null;
      },
    );
    return view(userId, workflow, await isOwner(subject, id));
  });
}

export async function confirm({
  userId,
  id,
  hash,
}: {
  userId: string;
  id: string;
  hash: string;
}): Promise<Outcome<WorkflowView>> {
  return guard(async () => {
    const subject = await requireSubject(userId);
    const workflow = await afterLostAnswer(
      () => confirmWorkflow(subject, id, hash),
      async () => {
        const now = await readWorkflow(subject, id);
        return now.confirmed && now.outgoing_hash === hash ? now : null;
      },
    );
    return view(userId, workflow, await isOwner(subject, id));
  });
}

export async function share({
  userId,
  id,
  shared,
}: {
  userId: string;
  id: string;
  shared: boolean;
}): Promise<Outcome<WorkflowView>> {
  return guard(async () => {
    const subject = await requireSubject(userId);
    if (subject.orgId.startsWith("private-"))
      throw new WorkflowProblem("invalid");
    return view(userId, await shareWorkflow(subject, id, shared), true);
  });
}

// Only an answer of "not found" counts, so a refusal never reads as deleted;
// no answer at all is "unknown".
export async function checkDeleted(userId: string, id: string) {
  try {
    await readWorkflow(await requireSubject(userId), id);
    return "there";
  } catch (error) {
    return isNotFound(error) ? "gone" : "unknown";
  }
}

// A delete that fails is tried once more; a 404 means it is gone already.
// With `ifVersion` it only deletes the version that was saved, so Undo of a
// first save never removes later changes.
export async function remove(userId: string, id: string, ifVersion?: number) {
  return guard(async () => {
    const subject = await requireSubject(userId);
    // The engine's delete takes no version, so the version is read right
    // before each try.
    const deleteIfStillSaved = async () => {
      if (ifVersion !== undefined) {
        const current = await readWorkflow(subject, id);
        if (current.version !== ifVersion) throw new WorkflowProblem("changed");
      }
      await deleteWorkflow(subject, id);
    };
    try {
      await deleteIfStillSaved();
    } catch (first) {
      if (isNotFound(first) || first instanceof WorkflowProblem) throw first;
      try {
        await deleteIfStillSaved();
      } catch (second) {
        if (
          second instanceof WorkflowProblem ||
          isNotFound(second) ||
          !(await isGone(subject, id))
        )
          throw second;
      }
    }
    logger.info("Deleted workflow");
    return true as const;
  });
}

// A colleague's workflow becomes one of their own: it leaves out the mailboxes
// and tags of the person who made it.
export async function makeCopy({
  userId,
  id,
  requestId,
  name,
}: {
  userId: string;
  id: string;
  requestId: string;
  name: string;
}): Promise<Outcome<WorkflowView>> {
  return guard(async () => {
    const subject = await requireSubject(userId);
    const source = await readWorkflow(subject, id);
    const content = copyContent(source, name);
    let workflow = await saveWorkflow(subject, {
      ...content,
      app: WORKFLOW_APP,
      request_id: requestId,
    });
    // Without the owner's tags the copy would match more than the original:
    // it waits, off, until its maker has looked at it.
    if (narrowsByTags(source) && workflow.state !== "off")
      workflow = await switchWorkflow(subject, workflow.id, false);
    return view(userId, workflow, true);
  });
}

function narrowsByTags(source: Workflow) {
  if (source.trigger.type !== "new_item") return false;
  const { tags, subject_id } = source.trigger.match;
  return Boolean(tags?.length || subject_id);
}

export function copyContent(source: Workflow, name: string) {
  const trigger =
    source.trigger.type === "new_item"
      ? {
          type: "new_item" as const,
          match: {
            ...(source.trigger.match.sources && {
              sources: source.trigger.match.sources,
            }),
            ...(source.trigger.match.people && {
              people: source.trigger.match.people,
            }),
            ...(source.trigger.match.words && {
              words: source.trigger.match.words,
            }),
          },
        }
      : source.trigger;
  return {
    name,
    kind: source.kind,
    trigger,
    steps: source.steps.map(
      ({ connection_id: _c, source: _s, subject_id: _id, ...step }) => step,
    ),
  };
}

export async function requireSubject(
  userId: string,
): Promise<EngineClaimSubject> {
  const subject = await getSubject(userId);
  if (!subject) throw new WorkflowProblem("setting_up");
  return subject;
}

export class WorkflowProblem extends Error {
  readonly problem: Problem;
  constructor(problem: Problem) {
    super(`workflow problem ${problem}`);
    this.problem = problem;
  }
}

export function problemOf(error: unknown): Problem {
  if (error instanceof WorkflowProblem) return error.problem;
  if (error instanceof EngineOffError) return "off";
  if (error instanceof EngineHttpError) {
    if (error.status === 404) return "gone";
    if (error.status === 403 && error.code === "person_forbidden")
      return "setting_up";
    if (error.status === 403) return "gone";
    if (error.status === 409 && error.code === "workflow_mailbox_missing")
      return "mailbox_missing";
    if (error.status === 409) return "changed";
    if (error.status === 400) return "invalid";
  }
  return "unreachable";
}

async function guard<T>(run: () => Promise<T>): Promise<Outcome<T>> {
  try {
    return { ok: true, value: await run() };
  } catch (error) {
    const problem = problemOf(error);
    logger.warn("Workflow call failed", {
      problem,
      status: error instanceof EngineHttpError ? error.status : undefined,
      code: error instanceof EngineHttpError ? error.code : undefined,
    });
    return { ok: false, problem };
  }
}

// A delete whose answers were lost may have worked.
async function isGone(subject: EngineClaimSubject, id: string) {
  try {
    await readWorkflow(subject, id);
    return false;
  } catch (error) {
    return isNotFound(error);
  }
}

function isNotFound(error: unknown) {
  return error instanceof EngineHttpError && error.status === 404;
}

async function isOwner(subject: EngineClaimSubject, id: string) {
  try {
    await listWorkflowVersions(subject, id);
    return true;
  } catch (error) {
    if (error instanceof EngineHttpError && error.status === 404) return false;
    return null;
  }
}

async function view(
  userId: string,
  workflow: Workflow,
  mine: boolean | null,
  openEmailAccountId?: string,
) {
  return toView({
    workflow,
    mine,
    mailboxes: await listMailboxes(userId, openEmailAccountId),
  });
}

// No answer is not "it failed": read again and see what is now true.
async function afterLostAnswer<T>(
  run: () => Promise<T>,
  check: () => Promise<T | null>,
): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (!(error instanceof EngineHttpError) || error.status !== 0) throw error;
    const now = await check().catch(() => null);
    if (now) return now;
    throw error;
  }
}
