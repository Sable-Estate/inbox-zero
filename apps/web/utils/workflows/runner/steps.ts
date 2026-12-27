import prisma from "@/utils/prisma";
import type { Logger } from "@/utils/logger";
import { searchEngine } from "@/utils/engine/search";
import { listTags } from "@/utils/engine/client";
import { setTagOnPlaces } from "@/utils/engine/tags/apply";
import { getEmailAccountWithAi } from "@/utils/user/get";
import { getEmailForLLM } from "@/utils/get-email-from-message";
import { saveResult } from "@/utils/workflows/runner/saved-result";
import { createCalendarEvent } from "@/utils/calendar/event-writer";
import { sendMobilePushNotification } from "@/utils/mobile-push";
import { buildDraftReplyBody } from "@/utils/email/reply-body";
import {
  getUserTier,
  hasAiAccess,
  premiumEntitlementSelect,
} from "@/utils/premium";
import { chooseName, chooseSearch } from "@/utils/ai/workflows/choose";
import {
  type ItemBlock,
  writeEvent,
  writeMail,
  writeText,
} from "@/utils/ai/workflows/write";
import {
  isMailItem,
  mailboxOfItem,
  openProvider,
  readLiveMail,
} from "@/utils/workflows/runner/mail";
import type { EmailProvider } from "@/utils/email/types";
import { ITEMS_PER_FIND } from "@/utils/workflows/runner/limits";
import type { Mailbox, PersonContext } from "@/utils/workflows/runner/person";
import type {
  ItemRef,
  RunContext,
  StepOutcome,
} from "@/utils/workflows/runner/state";
import type { WorkflowStep } from "@/utils/engine/workflow-types";

export type StepEnv = {
  person: PersonContext;
  runRowId: string;
  engineRunId: string;
  logger: Logger;
  // How many model calls the person may still make in the last 24 hours.
  modelCallsLeft: () => number;
  // Saved before something that must never happen twice is done.
  markStarted: (stepId: string) => Promise<void>;
};

export type StepResult = StepOutcome & { ends?: boolean };

const skipped = (code: string, ends = false): StepResult => ({
  report: { status: "skipped", code },
  ends,
});
const done = (extra: Partial<StepResult> = {}): StepResult => ({
  report: { status: "done" },
  ...extra,
});

const MODEL_STEPS = new Set([
  "find",
  "ask",
  "draft",
  "tag",
  "move",
  "create_event",
]);
export const OUTGOING_STEPS = new Set(["send", "reply", "forward"]);
// Steps that take over the text a Write step made.
const TEXT_STEPS = new Set(["save_output", "notify_me"]);

export function needsModel(step: WorkflowStep) {
  return MODEL_STEPS.has(step.do) || OUTGOING_STEPS.has(step.do);
}

// A person without AI access gets the step skipped and the run ended.
export async function hasModelAccess(userId: string) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { aiApiKey: true, premium: { select: premiumEntitlementSelect } },
  });
  if (!user) return false;
  return hasAiAccess(getUserTier(user.premium ?? undefined), !!user.aiApiKey);
}

export async function modelAccount(person: PersonContext, mailboxId?: string) {
  const id = mailboxId ?? person.mailboxes[0]?.emailAccountId;
  return id ? getEmailAccountWithAi({ emailAccountId: id }) : null;
}

// Runs one step that does not send. Texts of mails are read live and go to
// the model only through getEmailForLLM.
export async function runStep({
  step,
  ctx,
  env,
}: {
  step: WorkflowStep;
  ctx: RunContext;
  env: StepEnv;
}): Promise<StepResult> {
  if (step.do === "post" || step.do === "invite") {
    return skipped("not_available_yet");
  }
  if (needsModel(step)) {
    if (!(await hasModelAccess(env.person.userId))) {
      return skipped("no_ai_access", true);
    }
    if (env.modelCallsLeft() <= 0) return skipped("daily_limit", true);
  }
  switch (step.do) {
    case "find":
      return find(step, ctx, env);
    case "ask":
      return ask(step, ctx, env);
    case "draft":
      return draft(step, ctx, env);
    case "save_output":
      return save(step, ctx, env);
    case "tag":
      return tag(step, ctx, env);
    case "move":
      return move(step, ctx, env);
    case "archive":
    case "delete":
      return changeThreads(step, ctx, env);
    case "create_event":
      return createEvent(step, ctx, env);
    case "notify_me":
      return notify(step, ctx, env);
    default:
      return skipped("not_available_yet");
  }
}

async function find(step: WorkflowStep, ctx: RunContext, env: StepEnv) {
  const account = await modelAccount(env.person);
  if (!account) return skipped("mailbox_missing", true);
  const choice = await chooseSearch({
    emailAccount: account,
    instruction: step.instruction,
  });
  let triggerSender: string | null = null;
  if (choice.senderOfTrigger && ctx.trigger && isMailItem(ctx.trigger)) {
    const mail = await readLiveMail({
      person: env.person,
      item: ctx.trigger,
      logger: env.logger,
    });
    triggerSender = mail ? senderAddress(mail.headers.from) : null;
  }
  const people = [...choice.people, ...(triggerSender ? [triggerSender] : [])];
  const from =
    choice.daysBack === null
      ? undefined
      : new Date(Date.now() - choice.daysBack * 86_400_000).toISOString();
  const result = await searchEngine(env.person.userId, {
    ...(choice.words.length && { query: choice.words.join(" ") }),
    filters: {
      ...(people.length && { people: [people] }),
      ...(from && { dates: { from } }),
    },
    limit: ITEMS_PER_FIND,
  });
  const items = result.items
    .filter((i) => env.person.connections.has(i.connection_id))
    .slice(0, ITEMS_PER_FIND)
    .map(itemRefOf);
  return done({
    patch: { items },
    modelCalls: 1,
    report: { status: "done", item_ids: items.map((i) => i.itemId) },
  });
}

async function ask(step: WorkflowStep, ctx: RunContext, env: StepEnv) {
  const items = workItems(ctx);
  if (!items.length) return skipped("nothing_to_do");
  const account = await modelAccount(env.person);
  if (!account) return skipped("mailbox_missing", true);
  const blocks = await itemBlocks({ items, env });
  if (!blocks.length) return skipped("nothing_to_do");
  const result = await writeText({
    emailAccount: account,
    instruction: step.instruction,
    items: blocks,
    earlier: Object.values(ctx.texts),
  });
  return done({ addTexts: { [step.id]: result.text }, modelCalls: 1 });
}

async function draft(step: WorkflowStep, ctx: RunContext, env: StepEnv) {
  if (ctx.draft?.draftId) return done();
  // Started without an answer: the draft may exist, so it is never made again.
  if (ctx.started.includes(step.id)) {
    return {
      report: { status: "failed", code: "check_drafts" },
      ends: false,
    } satisfies StepResult;
  }
  const items = workItems(ctx);
  const later = ctx.steps.slice(ctx.cursor + 1);
  const takenOn = later.some(
    (s) => OUTGOING_STEPS.has(s.do) || TEXT_STEPS.has(s.do),
  );
  // A Find step that found nothing leaves no material to write from.
  if (
    !items.length &&
    ctx.steps.slice(0, ctx.cursor).some((s) => s.do === "find")
  )
    return skipped("nothing_to_do");
  // A reply draft answers one found conversation, and only when nothing
  // after this step takes the text.
  const answered = takenOn ? null : singleConversation(items);
  const mailbox = answered ? mailboxOfItem(env.person, answered) : undefined;
  if (answered && !mailbox) return skipped("mailbox_missing");
  const provider = mailbox ? await openProvider(mailbox, env.logger) : null;
  if (answered && provider && (await hasDraftIn(provider, answered)))
    return skipped("draft_exists");

  const account = await modelAccount(env.person);
  if (!account) return skipped("mailbox_missing", true);
  // Without a found item the person's words alone are written from.
  const blocks = items.length ? await itemBlocks({ items, env }) : [];
  if (items.length && !blocks.length) return skipped("nothing_to_do");
  const text = await writeMail({
    emailAccount: account,
    instruction: step.instruction,
    items: blocks,
    earlier: Object.values(ctx.texts),
  });
  if (takenOn) return done({ patch: { draft: text }, modelCalls: 1 });

  if (!(answered && mailbox && provider)) {
    const saved = await saveResult({
      person: env.person,
      engineRunId: env.engineRunId,
      stepId: step.id,
      text: text.text,
      subject: text.subject,
      items,
    });
    return done({
      patch: { draft: text },
      modelCalls: 1,
      report: { status: "done", output_ids: [saved.id] },
    });
  }
  // Writing took a while: a draft may have been made in the meantime.
  if (await hasDraftIn(provider, answered)) return skipped("draft_exists");
  await env.markStarted(step.id);
  const created = await provider.createDraft({
    to: "",
    subject: text.subject,
    messageHtml: await buildDraftReplyBody({
      text: text.text,
      emailAccountId: mailbox.emailAccountId,
      userId: env.person.userId,
    }),
    replyToMessageId: answered.itemId,
  });
  return done({
    patch: { draft: { ...text, draftId: created.id } },
    modelCalls: 1,
  });
}

async function save(step: WorkflowStep, ctx: RunContext, env: StepEnv) {
  const text = ctx.draft?.text ?? lastText(ctx);
  if (!text) return skipped("nothing_to_do");
  const saved = await saveResult({
    person: env.person,
    engineRunId: env.engineRunId,
    stepId: step.id,
    text,
    subject: ctx.draft?.subject,
    items: workItems(ctx),
  });
  return done({ report: { status: "done", output_ids: [saved.id] } });
}

async function tag(step: WorkflowStep, ctx: RunContext, env: StepEnv) {
  const items = workItems(ctx).filter(isMailItem);
  if (!items.length) return skipped("nothing_to_do");
  const account = await modelAccount(env.person);
  if (!account) return skipped("mailbox_missing", true);
  const { tags } = await listTags(env.person.subject);
  const name = await chooseName({
    emailAccount: account,
    instruction: step.instruction,
    kind: "tag",
    names: tags.map((t) => t.name),
  });
  const chosen = tags.find((t) => t.name === name);
  if (!chosen) return skipped("no_such_tag");
  const places = items.flatMap((item) => {
    const mailbox = mailboxOfItem(env.person, item);
    return mailbox && item.threadId
      ? [
          {
            kind: "email" as const,
            emailAccountId: mailbox.emailAccountId,
            threadId: item.threadId,
          },
        ]
      : [];
  });
  if (!places.length) return skipped("nothing_to_do");
  await setTagOnPlaces({
    userId: env.person.userId,
    places,
    tagId: chosen.id,
    state: "on",
  });
  return done({ modelCalls: 1 });
}

async function move(step: WorkflowStep, ctx: RunContext, env: StepEnv) {
  const items = workItems(ctx).filter((i) => isMailItem(i) && i.threadId);
  if (!items.length) return skipped("nothing_to_do");
  const account = await modelAccount(env.person);
  if (!account) return skipped("mailbox_missing", true);
  // Each mailbox is asked for its own folders, and its items move there.
  const byMailbox = new Map<string, { mailbox: Mailbox; threads: string[] }>();
  for (const item of items) {
    const mailbox = mailboxOfItem(env.person, item);
    if (!mailbox || !item.threadId) continue;
    const group = byMailbox.get(mailbox.emailAccountId) ?? {
      mailbox,
      threads: [],
    };
    group.threads.push(item.threadId);
    byMailbox.set(mailbox.emailAccountId, group);
  }
  if (!byMailbox.size) return skipped("mailbox_missing");
  let moved = 0;
  let modelCalls = 0;
  for (const { mailbox, threads } of byMailbox.values()) {
    const provider = await openProvider(mailbox, env.logger);
    const names =
      provider.name === "microsoft"
        ? flattenFolders(await provider.getFolders())
        : (await provider.getLabels()).map((l) => l.name);
    const name = await chooseName({
      emailAccount: account,
      instruction: step.instruction,
      kind: "folder",
      names,
    });
    modelCalls += 1;
    if (!name) continue;
    for (const threadId of threads) {
      await provider.moveThreadToFolder(threadId, mailbox.email, name);
      moved += 1;
    }
  }
  if (!moved) return { ...skipped("no_such_folder"), modelCalls };
  return done({ modelCalls });
}

async function changeThreads(
  step: WorkflowStep,
  ctx: RunContext,
  env: StepEnv,
) {
  const items = workItems(ctx).filter((i) => isMailItem(i) && i.threadId);
  if (!items.length) return skipped("nothing_to_do");
  for (const item of items) {
    const mailbox = mailboxOfItem(env.person, item);
    if (!mailbox || !item.threadId) continue;
    const provider = await openProvider(mailbox, env.logger);
    if (step.do === "archive") {
      await provider.archiveThread(item.threadId, mailbox.email);
    } else {
      await provider.trashThread(item.threadId, mailbox.email, "automation");
    }
  }
  return done();
}

async function createEvent(step: WorkflowStep, ctx: RunContext, env: StepEnv) {
  // Started without an answer: the event may exist, so it is never made again.
  if (ctx.started.includes(step.id)) {
    return {
      report: { status: "failed", code: "check_calendar" },
      ends: false,
    } satisfies StepResult;
  }
  const items = workItems(ctx);
  const account = await modelAccount(env.person);
  if (!account) return skipped("mailbox_missing", true);
  const blocks = await itemBlocks({ items, env });
  const event = await writeEvent({
    emailAccount: account,
    instruction: step.instruction,
    items: blocks,
    earlier: Object.values(ctx.texts),
  });
  const start = new Date(event.start);
  const end = new Date(event.end);
  if (
    Number.isNaN(start.getTime()) ||
    Number.isNaN(end.getTime()) ||
    end <= start
  ) {
    // Without an item that can be read, only the instruction could name the
    // day and time, and it did not.
    if (!blocks.length) return skipped("nothing_to_do");
    return {
      report: { status: "failed", code: "bad_event_time" },
    } satisfies StepResult;
  }
  await env.markStarted(step.id);
  await createCalendarEvent({
    emailAccountId: account.id,
    title: event.title,
    startTime: start,
    endTime: end,
    timezone: account.timezone ?? "UTC",
    attendees: [],
    locationType: "CUSTOM",
    locationValue: event.place,
    logger: env.logger,
  });
  return done({ modelCalls: 1 });
}

async function notify(step: WorkflowStep, ctx: RunContext, env: StepEnv) {
  const text = ctx.draft?.text ?? lastText(ctx) ?? step.instruction;
  const saved = await saveResult({
    person: env.person,
    engineRunId: env.engineRunId,
    stepId: step.id,
    text,
    subject: ctx.draft?.subject,
    items: workItems(ctx),
  });
  await sendMobilePushNotification({
    userId: env.person.userId,
    deduplicationKey: `workflow-notify:${env.engineRunId}:${step.id}`,
    notification: { title: "Workflow", body: text.slice(0, 200) },
    logger: env.logger,
  });
  return done({ report: { status: "done", output_ids: [saved.id] } });
}

function singleConversation(items: ItemRef[]) {
  const first = items[0];
  if (!first || !items.every(isMailItem)) return null;
  const key = (i: ItemRef) => i.threadId ?? i.itemId;
  return items.every((i) => key(i) === key(first)) ? first : null;
}

// One thread is read, not the whole list of drafts, to stay in the mailbox's
// request budget.
async function hasDraftIn(provider: EmailProvider, item: ItemRef) {
  if (!item.threadId) return false;
  const thread = await provider.getThread(item.threadId, {
    includeDrafts: true,
  });
  return thread.messages.some((m) => m.labelIds?.includes("DRAFT"));
}

export function workItems(ctx: RunContext) {
  return ctx.items;
}

function lastText(ctx: RunContext) {
  const texts = Object.values(ctx.texts);
  return texts.at(-1);
}

export async function itemBlocks({
  items,
  env,
}: {
  items: ItemRef[];
  env: StepEnv;
}): Promise<ItemBlock[]> {
  const blocks: ItemBlock[] = [];
  for (const item of items) {
    if (!env.person.connections.has(item.connectionId)) continue;
    if (isMailItem(item)) {
      const mail = await readLiveMail({
        person: env.person,
        item,
        logger: env.logger,
      });
      if (!mail) continue;
      const llm = getEmailForLLM(mail);
      blocks.push({
        label: "mail",
        text: `From: ${llm.from}\nTo: ${llm.to}\nSubject: ${llm.subject}\n\n${llm.content}`,
      });
    } else if (item.source === "slack" || item.source === "teams") {
      const row = await readChat(env.person, item);
      if (row) blocks.push({ label: "chat message", text: row });
    } else {
      // Files give name, date and people only.
      blocks.push({
        label: "file",
        text: [item.title, item.date, item.people?.join(", ")]
          .filter(Boolean)
          .join("\n"),
      });
    }
  }
  return blocks;
}

async function readChat(person: PersonContext, item: ItemRef) {
  const connection = person.connections.get(item.connectionId);
  if (!connection) return null;
  const row = await prisma.chatReadMessage.findFirst({
    where: {
      connectionId: connection.sourceRowId,
      providerMessageId: item.itemId,
      connection: { emailAccount: { userId: person.userId } },
    },
    select: { text: true, senderName: true },
  });
  return row ? `${row.senderName ?? ""}: ${row.text}` : null;
}

function itemRefOf(item: {
  connection_id: string;
  item_id: string;
  kind: string;
  source: string;
  title?: string;
  container?: { thread?: string };
  dates?: Record<string, string | undefined>;
  people?: { address?: string; name?: string }[];
}): ItemRef {
  return {
    connectionId: item.connection_id,
    itemId: item.item_id,
    kind: item.kind,
    source: item.source,
    threadId: item.container?.thread,
    title: item.title,
    date: item.dates?.sent_at ?? item.dates?.created_at,
    people: item.people?.flatMap((p) =>
      (p.address ?? p.name) ? [(p.address ?? p.name) as string] : [],
    ),
  };
}

export { itemRefOf };

function senderAddress(from: string) {
  const match = /<([^>]+)>/.exec(from);
  return (match?.[1] ?? from).trim();
}

function flattenFolders(
  folders: { displayName: string; childFolders: unknown[] }[],
): string[] {
  return folders.flatMap((f) => [
    f.displayName,
    ...flattenFolders(f.childFolders as typeof folders),
  ]);
}
