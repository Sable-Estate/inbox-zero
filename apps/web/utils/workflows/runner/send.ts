import prisma from "@/utils/prisma";
import {
  claimWorkflowStep,
  EngineHttpError,
  readWorkflow,
} from "@/utils/engine/client";
import { buildDraftReplyBody } from "@/utils/email/reply-body";
import { draftAttachmentKeys } from "@/utils/email/compose-draft";
import { isImapReadRefusal } from "@/utils/imap/errors";
import { describeHeldSend, holdAiSend } from "@/utils/mcp/send-confirmation";
import {
  cancelHeldEmail,
  findScheduledEmail,
  releaseHeldEmail,
} from "@/utils/scheduled-email/service";
import { validateRecipients } from "@/utils/mcp/recipients";
import { writeMail } from "@/utils/ai/workflows/write";
import type { Workflow, WorkflowStep } from "@/utils/engine/workflow-types";
import { isAutomaticMail } from "@/utils/workflows/runner/automatic";
import {
  ANSWERED_WITHIN_MS,
  AFTER_UNDO_MS,
} from "@/utils/workflows/runner/limits";
import {
  isMailItem,
  mailboxOfItem,
  openProvider,
  readLiveMail,
  resolveRecipients,
  sameRecipients,
} from "@/utils/workflows/runner/mail";
import type { Mailbox, PersonContext } from "@/utils/workflows/runner/person";
import { runnerHooks } from "@/utils/workflows/runner/hooks";
import { sendIdFor } from "@/utils/workflows/runner/send-id";
import type {
  RunContext,
  SavedLetter,
  SendProgress,
} from "@/utils/workflows/runner/state";
import {
  type StepEnv,
  type StepResult,
  hasModelAccess,
  itemBlocks,
  modelAccount,
} from "@/utils/workflows/runner/steps";
import type { NoticeKind } from "@/utils/workflows/runner/notice";

export type SendEnv = StepEnv & {
  workflowId: string;
  byHand: boolean;
  outgoingHash: string | null;
};

type Report = { status: "done" | "skipped" | "failed"; code?: string } | null;

export type SendSignal =
  | { kind: "stage"; stage: SendProgress["stage"]; waitUntil: Date | null }
  | { kind: "wait"; until: Date }
  | {
      kind: "settled";
      report: Report;
      ends: boolean;
      notice?: { kind: NoticeKind; key: string };
      // The workflow is gone: nothing can be reported.
      deleted?: boolean;
    };

const settled = (
  report: Report,
  ends: boolean,
  notice?: { kind: NoticeKind; key: string },
): SendSignal => ({ kind: "settled", report, ends, notice });

// Part D, steps (a) to (c): the letter is written once and saved whole; this
// returns it, or a result that skips the step.
export async function prepareLetter({
  step,
  ctx,
  env,
}: {
  step: WorkflowStep;
  ctx: RunContext;
  env: SendEnv;
}): Promise<
  | {
      ok: true;
      letter: SavedLetter;
      id: string;
      modelCalls: number;
      written?: { subject: string; text: string };
    }
  | { ok: false; result: StepResult }
> {
  const skip = (code: string, ends = false) => ({
    ok: false as const,
    result: { report: { status: "skipped" as const, code }, ends },
  });
  const kind = step.do as "send" | "reply" | "forward";

  const sending = chooseMailbox(step, ctx, env.person);
  if ("code" in sending) return skip(sending.code);

  const mailItem =
    ctx.trigger && isMailItem(ctx.trigger)
      ? ctx.trigger
      : ctx.items.find(isMailItem);
  const needsTarget =
    kind !== "send" ||
    (step.to ?? []).some((t) =>
      ["sender", "thread"].includes(t.trim().toLowerCase()),
    );
  const target = mailItem
    ? await readLiveMail({
        person: env.person,
        item: mailItem,
        logger: env.logger,
      })
    : null;
  if (needsTarget && !target) {
    return skip(kind === "send" ? "no_sender" : "nothing_to_do");
  }

  // The mailbox that holds the mail answered is home; the letter leaves from
  // the chosen one with sendFrom. A forward cannot.
  const holder = mailItem ? mailboxOfItem(env.person, mailItem) : undefined;
  const crosses =
    !!target &&
    !!holder &&
    holder.emailAccountId !== sending.mailbox.emailAccountId &&
    kind !== "send";
  if (crosses && kind === "forward") return skip("other_mailbox");
  const home = crosses && holder ? holder : sending.mailbox;

  const resolved = resolveRecipients({
    to: step.to ?? [],
    sendingMailbox: sending.mailbox,
    target: triggerMailOnly(ctx, target),
    ownAddresses: env.person.filter.ownAddresses,
  });
  if (!resolved.ok) return skip(resolved.code);

  const usesOthersMail = (step.to ?? []).some((t) =>
    ["sender", "thread"].includes(t.trim().toLowerCase()),
  );
  if (usesOthersMail && target && isAutomaticMail({ ...target.headers })) {
    return skip("automatic_mail");
  }

  const answersConversation = !!target && (kind === "reply" || usesOthersMail);
  const conversationKey =
    answersConversation && target?.threadId
      ? `${env.workflowId}:${home.emailAccountId}:${target.threadId}`
      : null;
  if (
    conversationKey &&
    (await answeredRecently(
      env.person.personId,
      env.workflowId,
      conversationKey,
    ))
  ) {
    return skip("answered_already");
  }

  try {
    validateRecipients(resolved.recipients.join(", "));
  } catch {
    return skip("invalid_recipient");
  }

  let modelCalls = 0;
  let text = ctx.draft;
  if (!text) {
    // An earlier Write step that made no text had nothing to write from.
    if (earlierWriteWithoutText(ctx)) return skip("nothing_to_do");
    if (!(await hasModelAccess(env.person.userId))) {
      return skip("no_ai_access", true);
    }
    if (env.modelCallsLeft() <= 0) return skip("daily_limit", true);
    const account = await modelAccount(
      env.person,
      sending.mailbox.emailAccountId,
    );
    if (!account) return skip("mailbox_missing");
    const blocks = await itemBlocks({ items: ctx.items, env });
    text = await writeMail({
      emailAccount: account,
      instruction: step.instruction,
      items: blocks,
      earlier: Object.values(ctx.texts),
    });
    modelCalls = 1;
  }

  const original = target?.headers.subject ?? "";
  const subject =
    kind === "reply"
      ? prefixed("Re:", original)
      : kind === "forward"
        ? prefixed("Fwd:", original)
        : text.subject;
  const messageHtml = await buildDraftReplyBody({
    text: text.text,
    emailAccountId: sending.mailbox.emailAccountId,
    userId: env.person.userId,
  });
  const to = resolved.recipients.join(", ");

  const email: SavedLetter["email"] = { to, subject, messageHtml };
  let forwardDraftId: string | undefined;
  if (kind === "reply" && target) {
    email.replyToEmail = {
      threadId: crosses ? undefined : target.threadId,
      messageId: crosses ? undefined : target.id,
      headerMessageId: target.headers["message-id"],
      references: target.headers.references,
    };
    if (crosses) {
      email.sendFrom = {
        emailAccountId: sending.mailbox.emailAccountId,
        headerMessageId: target.headers["message-id"],
        references: target.headers.references,
      };
    }
  }
  if (kind === "forward" && target) {
    const provider = await openProvider(home, env.logger);
    const draft = await provider.createDraft({
      to,
      subject,
      messageHtml,
      forwardedMessageId: target.id,
    });
    forwardDraftId = draft.id;
    // A server that refuses to read the new draft back still made it.
    const attachments =
      (
        await provider.getDraftAttachments(draft.id).catch((error) => {
          if (isImapReadRefusal(error)) return null;
          throw error;
        })
      )?.attachments ?? [];
    email.providerDraftId = draft.id;
    email.confirmedAttachments = draftAttachmentKeys(attachments);
  }

  const letter: SavedLetter = {
    kind,
    emailAccountId: home.emailAccountId,
    provider: home.provider,
    threadId: target?.threadId ?? null,
    messageIds: kind === "reply" && target && !crosses ? [target.id] : [],
    recipients: resolved.recipients,
    email,
    forwardDraftId,
    conversationKey,
  };
  return {
    ok: true,
    letter,
    id: sendIdFor(env.engineRunId, step.id),
    modelCalls,
    written: modelCalls
      ? { subject: text.subject, text: text.text }
      : undefined,
  };
}

// Part D steps (c) to (g), one stage at a time. Every stage can be repeated
// after a crash: the id is the same, so the same letter and the same claim.
export async function continueSend({
  step,
  send,
  ctx,
  env,
  now,
}: {
  step: WorkflowStep;
  send: SendProgress;
  ctx: RunContext;
  env: SendEnv;
  now: Date;
}): Promise<SendSignal> {
  const { letter, id } = send;
  const log = env.logger;

  // A mailbox that is gone takes its letters with it.
  const exists = await prisma.emailAccount.findFirst({
    where: { id: letter.emailAccountId, userId: env.person.userId },
    select: { id: true },
  });
  if (!exists)
    return settled(
      { status: "skipped", code: "mailbox_missing" },
      true,
      undefined,
    );

  if (send.stage === "held") {
    if (send.waitUntil && now < new Date(send.waitUntil)) {
      return { kind: "wait", until: new Date(send.waitUntil) };
    }
    const workflow = await fetchWorkflow(env);
    if (workflow === "gone")
      return cancelThenSettle(env, letter, id, "deleted", true);
    if (!isAllowed(workflow, env)) {
      return cancelThenSettle(
        env,
        letter,
        id,
        refusedCode(workflow, env),
        false,
        noticeFor(workflow, env),
      );
    }
    const row = await findScheduledEmail(letter.emailAccountId, id);
    if (row) await releaseHeldEmail(row, log, now);
    await runnerHooks.after("release");
    return fromLetter(letter, id, env, now);
  }

  // stage "saved": claim, then hold. A letter that is already
  // waiting under this id (the process stopped before the stage was saved) is
  // taken on as held, so nothing here can settle a letter that is still on its way.
  const waiting = await findScheduledEmail(letter.emailAccountId, id);
  if (waiting) return fromWaiting(waiting, letter, id, env, now);

  if (
    letter.conversationKey &&
    (await answeredRecently(
      env.person.personId,
      env.workflowId,
      letter.conversationKey,
      env.runRowId,
      { savedAt: send.savedAt ?? "" },
    ))
  ) {
    await dropForwardDraft(env, letter);
    return settled({ status: "skipped", code: "answered_already" }, true);
  }

  const recheck = await recipientsNow({ step, ctx, env });
  if (!recheck || !sameRecipients(recheck, letter.recipients)) {
    await dropForwardDraft(env, letter);
    return settled({ status: "failed", code: "recipients_changed" }, true);
  }

  const answer = await claimTwice(env, id, send.stepId);
  if (answer === "gone")
    return { kind: "settled", report: null, ends: true, deleted: true };
  // The engine does not answer: nothing is sent, and the caller counts it as
  // trouble so that the run is not kept open for ever.
  if (answer === "silent")
    throw new Error("the engine did not answer the claim");

  await runnerHooks.after("claim");
  if (answer.may_send) {
    const held = await holdAiSend({
      emailAccountId: letter.emailAccountId,
      provider: letter.provider,
      mutationId: id,
      threadId: letter.threadId,
      messageIds: letter.messageIds,
      email: letter.email,
      logger: log,
    });
    await runnerHooks.after("hold");
    const sendsAt = held.sendsAt ? new Date(held.sendsAt) : now;
    return {
      kind: "stage",
      stage: "held",
      waitUntil: new Date(sendsAt.getTime() + AFTER_UNDO_MS),
    };
  }

  if (answer.status === "pending") {
    const workflow = await fetchWorkflow(env);
    if (workflow === "gone")
      return { kind: "settled", report: null, ends: true, deleted: true };
    await dropForwardDraft(env, letter);
    return settled(
      { status: "skipped", code: refusedCode(workflow, env) },
      true,
      noticeFor(workflow, env),
    );
  }

  // Claim uncertain (or answered otherwise): by the letter if one exists.
  const row = await findScheduledEmail(letter.emailAccountId, id);
  if (row) return fromWaiting(row, letter, id, env, now);
  const cancelled = await cancelHeldEmail(letter.emailAccountId, id);
  if (cancelled === "cancelled") {
    await dropForwardDraft(env, letter);
    return settled({ status: "failed", code: "send_interrupted" }, true);
  }
  return fromLetter(letter, id, env, now);
}

// A letter still waiting goes the way of a held one: allowed again, then
// released here, so it does not depend on the general cron being fast.
function fromWaiting(
  row: NonNullable<Awaited<ReturnType<typeof findScheduledEmail>>>,
  letter: SavedLetter,
  id: string,
  env: SendEnv,
  now: Date,
): Promise<SendSignal> | SendSignal {
  if (row.heldForUndo && row.status === "PENDING") {
    return {
      kind: "stage",
      stage: "held",
      waitUntil: new Date(row.sendAt.getTime() + AFTER_UNDO_MS),
    };
  }
  return fromLetter(letter, id, env, now);
}

// Part D 5: every answer about the letter has one meaning.
async function fromLetter(
  letter: SavedLetter,
  id: string,
  env: SendEnv,
  now: Date,
): Promise<SendSignal> {
  const described = await describeHeldSend({
    emailAccountId: letter.emailAccountId,
    provider: letter.provider,
    mutationId: id,
    logger: env.logger,
  });
  switch (described.status) {
    case "sent":
      return settled({ status: "done" }, false);
    case "held":
    case "sending":
    case "scheduled": {
      const sendsAt = described.sendsAt ? new Date(described.sendsAt) : now;
      const until = new Date(
        Math.max(sendsAt.getTime() + AFTER_UNDO_MS, now.getTime() + 5000),
      );
      return { kind: "wait", until };
    }
    case "cancelled":
      await dropForwardDraft(env, letter);
      return settled({ status: "skipped", code: "undone" }, true);
    case "failed":
      await dropForwardDraft(env, letter);
      return settled({ status: "failed", code: "not_sent" }, true);
    case "needs_sign_in":
      await cancelHeldEmail(letter.emailAccountId, id);
      await dropForwardDraft(env, letter);
      return settled({ status: "failed", code: "sign_in_needed" }, true, {
        kind: "sign_in_needed",
        key: env.engineRunId,
      });
    default:
      return settled({ status: "failed", code: "check_sent" }, true, {
        kind: "check_sent",
        key: env.engineRunId,
      });
  }
}

// The run is stopped from outside, or the workflow is no longer allowed: a
// waiting letter is taken back. Too late means it is already on its way, and
// then the letter decides.
export async function stopSend({
  send,
  env,
  code,
  status = "skipped",
  now,
}: {
  send: SendProgress;
  env: SendEnv;
  code: string;
  status?: "skipped" | "failed";
  now: Date;
}): Promise<SendSignal> {
  return cancelThenSettle(
    env,
    send.letter,
    send.id,
    code,
    false,
    undefined,
    now,
    status,
  );
}

async function cancelThenSettle(
  env: SendEnv,
  letter: SavedLetter,
  id: string,
  code: string,
  deleted: boolean,
  notice?: { kind: NoticeKind; key: string },
  now = new Date(),
  status: "skipped" | "failed" = "skipped",
): Promise<SendSignal> {
  const result = await cancelHeldEmail(letter.emailAccountId, id);
  if (result === "too_late") return fromLetter(letter, id, env, now);
  await dropForwardDraft(env, letter);
  if (deleted)
    return { kind: "settled", report: null, ends: true, deleted: true };
  return settled({ status, code }, true, notice);
}

async function claimTwice(env: SendEnv, id: string, stepId: string) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      return await claimWorkflowStep(
        env.person.subject,
        env.engineRunId,
        stepId,
        id,
      );
    } catch (error) {
      if (error instanceof EngineHttpError && error.status === 404)
        return "gone" as const;
      if (
        error instanceof EngineHttpError &&
        (error.status === 0 || error.status >= 500)
      ) {
        continue;
      }
      throw error;
    }
  }
  return "silent" as const;
}

export async function fetchWorkflow(
  env: Pick<SendEnv, "person" | "workflowId">,
) {
  try {
    return await readWorkflow(env.person.subject, env.workflowId);
  } catch (error) {
    if (error instanceof EngineHttpError && error.status === 404)
      return "gone" as const;
    throw error;
  }
}

export function isAllowed(
  workflow: Workflow,
  env: Pick<SendEnv, "byHand" | "outgoingHash">,
) {
  return (
    workflow.confirmed &&
    workflow.outgoing_hash === env.outgoingHash &&
    workflow.missing_mailboxes.length === 0 &&
    (env.byHand || workflow.state === "ready")
  );
}

export function refusedCode(workflow: Workflow, env: Pick<SendEnv, "byHand">) {
  if (workflow.state === "off" && !env.byHand) return "switched_off";
  if (workflow.missing_mailboxes.length) return "mailbox_missing";
  return "needs_confirmation";
}

export function noticeFor(
  workflow: Workflow,
  env: Pick<SendEnv, "byHand">,
): { kind: NoticeKind; key: string } | undefined {
  if (env.byHand) return;
  const code = refusedCode(workflow, env);
  if (code === "needs_confirmation") {
    return {
      kind: "needs_confirmation",
      key: workflow.outgoing_hash ?? workflow.id,
    };
  }
  if (code === "mailbox_missing") {
    return {
      kind: "mailbox_missing",
      key: workflow.missing_mailboxes[0]?.connection_id ?? workflow.id,
    };
  }
  return;
}

// The recipients the step gives now, for comparison with the saved letter.
async function recipientsNow({
  step,
  ctx,
  env,
}: {
  step: WorkflowStep;
  ctx: RunContext;
  env: SendEnv;
}) {
  const sending = chooseMailbox(step, ctx, env.person);
  if ("code" in sending) return null;
  const mailItem =
    ctx.trigger && isMailItem(ctx.trigger)
      ? ctx.trigger
      : ctx.items.find(isMailItem);
  const target = mailItem
    ? await readLiveMail({
        person: env.person,
        item: mailItem,
        logger: env.logger,
      })
    : null;
  const resolved = resolveRecipients({
    to: step.to ?? [],
    sendingMailbox: sending.mailbox,
    target: triggerMailOnly(ctx, target),
    ownAddresses: env.person.filter.ownAddresses,
  });
  return resolved.ok ? resolved.recipients : null;
}

async function dropForwardDraft(env: SendEnv, letter: SavedLetter) {
  if (!letter.forwardDraftId) return;
  const mailbox = env.person.mailboxes.find(
    (m) => m.emailAccountId === letter.emailAccountId,
  );
  if (!mailbox) return;
  try {
    const provider = await openProvider(mailbox, env.logger);
    await provider.deleteDraft(letter.forwardDraftId);
  } catch {
    env.logger.warn("Could not delete the draft made for a forward");
  }
}

function chooseMailbox(
  step: WorkflowStep,
  ctx: RunContext,
  person: PersonContext,
): { mailbox: Mailbox } | { code: string } {
  if (step.connection_id) {
    const found = person.mailboxes.find(
      (m) => m.connectionId === step.connection_id,
    );
    return found ? { mailbox: found } : { code: "mailbox_missing" };
  }
  const fromTrigger =
    ctx.trigger && isMailItem(ctx.trigger)
      ? mailboxOfItem(person, ctx.trigger)
      : undefined;
  if (fromTrigger) return { mailbox: fromTrigger };
  if (person.mailboxes.length === 1) return { mailbox: person.mailboxes[0] };
  return { code: "choose_mailbox" };
}

// `sender` and `thread` mean the mail that started the run, never a mail a
// search found.
function triggerMailOnly<T>(ctx: RunContext, target: T | null) {
  return ctx.trigger && isMailItem(ctx.trigger) ? target : null;
}

function prefixed(prefix: string, subject: string) {
  return subject.toLowerCase().startsWith(prefix.toLowerCase())
    ? subject
    : `${prefix} ${subject}`.trim();
}

// One workflow answers the same conversation at most once in 24 hours. A
// letter that waits in another run counts as an answer while it waits. Before
// this run has a letter of its own every waiting one counts; afterwards a
// letter that is held counts, and one that is only saved counts when it was
// saved earlier (then by run id), so of two runs the later one gives way.
async function answeredRecently(
  personId: string,
  workflowId: string,
  key: string,
  exceptRowId?: string,
  own?: { savedAt: string },
) {
  const since = new Date(Date.now() - ANSWERED_WITHIN_MS);
  const rows = await prisma.$queryRaw<{ n: bigint }[]>`
    SELECT COUNT(*) AS n FROM "WorkflowRun"
    WHERE "personId" = ${personId} AND "workflowId" = ${workflowId}
      AND "createdAt" >= ${since}
      AND "id" IS DISTINCT FROM ${exceptRowId ?? null}
      AND (
        (COALESCE(state->'counts'->'answered', state->'ctx'->'answered', '[]'::jsonb)) @> to_jsonb(${key}::text)
        OR (
          "finishedAt" IS NULL AND state->>'phase' = 'sending'
          AND state->'send'->'letter'->>'conversationKey' = ${key}
          AND (
            NOT ${!!own}::boolean
            OR state->'send'->>'stage' = 'held'
            OR COALESCE(state->'send'->>'savedAt', '') < ${own?.savedAt ?? ""}
            OR (
              COALESCE(state->'send'->>'savedAt', '') = ${own?.savedAt ?? ""}
              AND "id" < ${exceptRowId ?? ""}
            )
          )
        )
      )`;
  return Number(rows[0]?.n ?? 0) > 0;
}

function earlierWriteWithoutText(ctx: RunContext) {
  const wrote = ctx.steps
    .slice(0, ctx.cursor)
    .some((s) => s.do === "draft" || s.do === "ask");
  // A letter that already left keeps its text under its own step.
  return wrote && Object.keys(ctx.texts).length === 0;
}
