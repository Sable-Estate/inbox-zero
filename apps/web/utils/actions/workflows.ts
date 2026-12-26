"use server";

import { after } from "next/server";
import { actionClient } from "@/utils/actions/safe-action";
import {
  confirmWorkflowBody,
  copyWorkflowBody,
  draftFromOutputBody,
  draftFromRuleBody,
  draftFromWordsBody,
  restoreWorkflowBody,
  saveWorkflowBody,
  shareWorkflowBody,
  startRunBody,
  switchWorkflowBody,
  undoSendBody,
  removeWorkflowBody,
  workflowIdBody,
} from "@/utils/actions/workflows.validation";
import { isEngineOn, type Outcome } from "@/utils/workflows/service";
import * as service from "@/utils/workflows/service";
import {
  draftFromOutput,
  draftFromRule,
  draftFromWords,
} from "@/utils/workflows/draft/draft";
import type { DraftResult } from "@/utils/workflows/draft/types";
import {
  copyWorkflowToDrive,
  hasWaitingMail,
  hasWorkflowCopy,
  joined,
  startWorkflowByHand,
  stopWorkflow,
  trashWorkflowCopy,
  undoWorkflowSend,
} from "@/utils/workflows/joined";
import { getEmailAccountWithAi } from "@/utils/user/get";
import type { Logger } from "@/utils/logger";

const TAKE_BACK_WAITS_MS = [300, 700];

export const saveWorkflowAction = actionClient
  .metadata({ name: "saveWorkflow" })
  .inputSchema(saveWorkflowBody)
  .action(
    async ({
      ctx: { userId, emailAccountId, logger },
      parsedInput: { id, from, content, requestId, confirm },
    }) => {
      const result = await service.save({
        userId,
        id,
        from,
        content,
        requestId,
        confirm,
        openEmailAccountId: emailAccountId,
      });
      if (!result.ok) return result;
      const tookBack = id
        ? await takeBackWaitingMail({ userId, workflowId: id, logger })
        : true;
      copyToDriveLater({
        userId,
        emailAccountId,
        workflowId: result.value.id,
      });
      return withMailNote(result, tookBack);
    },
  );

export const restoreWorkflowAction = actionClient
  .metadata({ name: "restoreWorkflow" })
  .inputSchema(restoreWorkflowBody)
  .action(
    async ({
      ctx: { userId, emailAccountId, logger },
      parsedInput: { id, version, from },
    }) => {
      const result = await service.restore({ userId, id, version, from });
      if (!result.ok) return result;
      const tookBack = await takeBackWaitingMail({
        userId,
        workflowId: id,
        logger,
      });
      copyToDriveLater({ userId, emailAccountId, workflowId: id });
      return withMailNote(result, tookBack);
    },
  );

export const switchWorkflowAction = actionClient
  .metadata({ name: "switchWorkflow" })
  .inputSchema(switchWorkflowBody)
  .action(async ({ ctx: { userId, logger }, parsedInput: { id, on } }) => {
    const result = await service.switchOnOff({ userId, id, on });
    if (!result.ok || on) return result;
    const tookBack = await takeBackWaitingMail({
      userId,
      workflowId: id,
      logger,
    });
    return withMailNote(result, tookBack);
  });

export const confirmWorkflowAction = actionClient
  .metadata({ name: "confirmWorkflow" })
  .inputSchema(confirmWorkflowBody)
  .action(async ({ ctx: { userId }, parsedInput: { id, outgoingHash } }) =>
    service.confirm({ userId, id, hash: outgoingHash }),
  );

export const shareWorkflowAction = actionClient
  .metadata({ name: "shareWorkflow" })
  .inputSchema(shareWorkflowBody)
  .action(async ({ ctx: { userId }, parsedInput: { id, shared } }) =>
    service.share({ userId, id, shared }),
  );

// Delete is final in the engine: this only switches it off, so the screen can
// hide it and offer Undo. removeWorkflowAction sends the real delete.
export const hideWorkflowAction = actionClient
  .metadata({ name: "hideWorkflow" })
  .inputSchema(workflowIdBody)
  .action(async ({ ctx: { userId, logger }, parsedInput: { id } }) => {
    const result = await service.switchOnOff({ userId, id, on: false });
    if (!result.ok) return result;
    const tookBack = await takeBackWaitingMail({
      userId,
      workflowId: id,
      logger,
    });
    return withMailNote(result, tookBack);
  });

export const removeWorkflowAction = actionClient
  .metadata({ name: "removeWorkflow" })
  .inputSchema(removeWorkflowBody)
  .action(
    async ({
      ctx: { userId, emailAccountId, logger },
      parsedInput: { id, ifVersion },
    }) => {
      // An Undo that is refused must not touch what the newer version waits for.
      if (ifVersion === undefined)
        await takeBackWaitingMail({ userId, workflowId: id, logger });
      const result = await service.remove(userId, id, ifVersion);
      // A workflow that is gone already may have left its copy behind. Mail
      // held while the delete was on its way is taken back after it too; when
      // that fails the screen asks the clean-up to try again.
      if (result.ok || result.problem === "gone") {
        const tookBack = await takeBackWaitingMail({
          userId,
          workflowId: id,
          logger,
        });
        if (!tookBack)
          return { ok: false as const, problem: "unreachable" as const };
        removeCopyLater({ userId, emailAccountId, workflowId: id, logger });
      }
      return result;
    },
  );

// For a delete or an Undo that got no answer and was found gone afterwards.
// The engine is asked again, so a workflow that is still there is not touched.
// The drive copy goes last, so a failed take-back leaves it for a second try.
export const cleanUpGoneWorkflowAction = actionClient
  .metadata({ name: "cleanUpGoneWorkflow" })
  .inputSchema(workflowIdBody)
  .action(
    async ({
      ctx: { userId, emailAccountId, logger },
      parsedInput: { id },
    }): Promise<Outcome<boolean>> => {
      const waiting = await hasWaitingMail({ userId, workflowId: id });
      const copy = await readCopy({ userId, emailAccountId, workflowId: id });
      if (!waiting && copy === "none") return { ok: true, value: false };
      // A drive that could not be read is no reason to touch waiting mail.
      if (!waiting && copy === "unknown")
        return { ok: false, problem: "unreachable" };
      const deleted = await service.checkDeleted(userId, id);
      if (deleted === "unknown") return { ok: false, problem: "unreachable" };
      if (deleted === "there") return { ok: true, value: false };
      const tookBack = waiting
        ? await takeBackWaitingMail({ userId, workflowId: id, logger })
        : true;
      if (!tookBack) return { ok: false, problem: "unreachable" };
      removeCopyLater({ userId, emailAccountId, workflowId: id, logger });
      return { ok: true, value: true };
    },
  );

export const copyWorkflowAction = actionClient
  .metadata({ name: "copyWorkflow" })
  .inputSchema(copyWorkflowBody)
  .action(
    async ({
      ctx: { userId, emailAccountId },
      parsedInput: { id, requestId, name },
    }) => {
      const result = await service.makeCopy({ userId, id, requestId, name });
      if (result.ok)
        copyToDriveLater({
          userId,
          emailAccountId,
          workflowId: result.value.id,
        });
      return result;
    },
  );

export const draftFromWordsAction = actionClient
  .metadata({ name: "draftWorkflowFromWords" })
  .inputSchema(draftFromWordsBody)
  .action(async ({ ctx: { emailAccountId }, parsedInput }) =>
    drafting(emailAccountId, (emailAccount) =>
      draftFromWords({ emailAccount, ...parsedInput }),
    ),
  );

export const draftFromRuleAction = actionClient
  .metadata({ name: "draftWorkflowFromRule" })
  .inputSchema(draftFromRuleBody)
  .action(async ({ ctx: { emailAccountId }, parsedInput }) =>
    drafting(emailAccountId, (emailAccount) =>
      draftFromRule({ emailAccount, ...parsedInput }),
    ),
  );

export const draftFromOutputAction = actionClient
  .metadata({ name: "draftWorkflowFromOutput" })
  .inputSchema(draftFromOutputBody)
  .action(async ({ ctx: { emailAccountId }, parsedInput }) =>
    drafting(emailAccountId, (emailAccount) =>
      draftFromOutput({ emailAccount, ...parsedInput }),
    ),
  );

export const startRunAction = actionClient
  .metadata({ name: "startWorkflowRun" })
  .inputSchema(startRunBody)
  .action(async ({ ctx: { userId }, parsedInput: { id, clickId } }) => {
    if (!joined.runner || !service.isEngineOn())
      return { ok: false as const, problem: "off" as const };
    try {
      const started = await startWorkflowByHand({
        userId,
        workflowId: id,
        clickId,
      });
      return "runId" in started
        ? { ok: true as const, value: { runId: started.runId } }
        : { ok: false as const, problem: started.problem };
    } catch {
      return { ok: false as const, problem: "unreachable" as const };
    }
  });

export const undoSendAction = actionClient
  .metadata({ name: "undoWorkflowSend" })
  .inputSchema(undoSendBody)
  .action(async ({ ctx: { userId }, parsedInput: { runId, stepId } }) => {
    if (!joined.runner) return "failed" as const;
    try {
      return await undoWorkflowSend({ userId, runId, stepId });
    } catch {
      // Not "too late": the letter may still be sent.
      return "failed" as const;
    }
  });

async function drafting(
  emailAccountId: string,
  run: (
    emailAccount: NonNullable<
      Awaited<ReturnType<typeof getEmailAccountWithAi>>
    >,
  ) => Promise<DraftResult | null>,
): Promise<Outcome<DraftResult>> {
  if (!isEngineOn()) return { ok: false, problem: "off" };
  const emailAccount = await getEmailAccountWithAi({ emailAccountId });
  if (!emailAccount) return { ok: false, problem: "gone" };
  const result = await run(emailAccount);
  return result ? { ok: true, value: result } : { ok: false, problem: "gone" };
}

// Mail waiting for a workflow that was switched off, changed or deleted is
// taken back, at most three times within a few seconds. When that fails the
// change stays, and the answer tells the person one letter may still go.
async function takeBackWaitingMail({
  userId,
  workflowId,
  logger,
}: {
  userId: string;
  workflowId: string;
  logger: Logger;
}) {
  for (let attempt = 0; attempt <= TAKE_BACK_WAITS_MS.length; attempt++) {
    if (attempt > 0) await sleep(TAKE_BACK_WAITS_MS[attempt - 1]);
    try {
      await stopWorkflow({ userId, workflowId });
      return true;
    } catch {
      logger.warn("Waiting mail could not be taken back", { attempt });
    }
  }
  return false;
}

function withMailNote<T extends { ok: true }>(result: T, tookBack: boolean) {
  return tookBack ? result : { ...result, mailMayStillGo: true as const };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function readCopy(input: {
  userId: string;
  emailAccountId: string;
  workflowId: string;
}) {
  try {
    return (await hasWorkflowCopy(input)) ? "there" : "none";
  } catch {
    return "unknown";
  }
}

function removeCopyLater({
  userId,
  emailAccountId,
  workflowId,
  logger,
}: {
  userId: string;
  emailAccountId: string;
  workflowId: string;
  logger: Logger;
}) {
  after(async () => {
    try {
      await trashWorkflowCopy({ userId, emailAccountId, workflowId });
    } catch {
      logger.warn("The Raven Drive copy could not be removed");
    }
  });
}

function copyToDriveLater({
  userId,
  emailAccountId,
  workflowId,
}: {
  userId: string;
  emailAccountId: string;
  workflowId: string;
}) {
  after(async () => {
    try {
      await copyWorkflowToDrive({ userId, emailAccountId, workflowId });
    } catch {
      // The copy is never a reason to fail or wait.
    }
  });
}
