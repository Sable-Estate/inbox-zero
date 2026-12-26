import prisma from "@/utils/prisma";
import {
  addSubjectMember,
  createSubject,
  getSubject,
  removeShare,
  removeSubjectMember,
  sharesMine,
  listSubjects,
  updateSubject,
} from "@/utils/engine/client";
import {
  ensureEngineConnection,
  ensurePerson,
  isUniqueViolation,
  PERSON_ORG_SQL,
} from "@/utils/engine/identity";
import type { EngineSource, ProjectKind } from "@/utils/engine/types";
import {
  ProjectRefusedError,
  ProjectUnavailableError,
  requireProjectPerson,
  viaEngine,
} from "@/utils/projects/access";
import { addableSources } from "@/utils/projects/sources";
import { dropGoneShare } from "@/utils/projects/worker";
import {
  getGmailClientForEmail,
  getOutlookClientForEmail,
} from "@/utils/email-account-client";
import {
  graphGet,
  isAllowedMessagesLink,
  type GraphContext,
  type GraphPage,
} from "@/utils/engine/mail/outlook-graph";
import { folderTree } from "@/utils/engine/mail/outlook-folders";
import { LocalMailSyncPausedError } from "@/utils/email/local-mail-sync-budget";
import { createRunClock } from "@/utils/engine/run-clock";
import { createScopedLogger } from "@/utils/logger";
import { MAILBOX_BUSY, SHARE_STANDING } from "@/utils/projects/messages";

const logger = createScopedLogger("projects-actions");

const MAX_CONVERSATION_PAGES = 10;
const MAILBOX_BUSY_RETRIES = 2;

export const UNDO_MS = 60 * 1000;

// A project its owner has deleted is gone for everybody, whatever they ask.
async function assertNotHidden(projectId: string) {
  const hidden = await prisma.projectHidden.findUnique({
    where: { projectId },
  });
  if (hidden) throw new ProjectUnavailableError();
}

export async function createProject(
  userId: string,
  input: { name: string; kind: ProjectKind },
) {
  const person = await requireProjectPerson(userId);
  const name = input.name.trim();
  if (!name) throw new ProjectRefusedError("invalid_request");
  const created = await viaEngine(() =>
    createSubject(person.claim, { name, type: input.kind }),
  );
  return { id: created.id };
}

export async function changeProject(
  userId: string,
  projectId: string,
  change: { name?: string; archived?: boolean },
) {
  const person = await requireProjectPerson(userId);
  await assertNotHidden(projectId);
  await viaEngine(() => updateSubject(person.claim, projectId, change));
}

export async function takeOverProject(userId: string, projectId: string) {
  const person = await requireProjectPerson(userId);
  await viaEngine(() =>
    updateSubject(person.claim, projectId, { owner_id: person.personId }),
  );
}

// Colleagues of the project's organization who are not members yet.
export async function listColleagues(userId: string, projectId: string) {
  const person = await requireProjectPerson(userId);
  const detail = await viaEngine(() => getSubject(person.claim, projectId));
  const memberUserIds = await prisma.enginePerson.findMany({
    where: { id: { in: detail.members.map((m) => m.person_id) } },
    select: { userId: true },
  });
  const rows = await prisma.$queryRaw<
    { user_id: string; name: string | null; email: string }[]
  >`
    SELECT o.user_id, u.name, u.email FROM (${PERSON_ORG_SQL}) o
    JOIN "User" u ON u.id = o.user_id
    WHERE o.org_id = ${detail.org_id}
      AND o.user_id <> ${userId}
      AND o.user_id <> ALL(${memberUserIds.map((m) => m.userId)}::text[])
    ORDER BY u.name NULLS LAST, u.email
    LIMIT 200`;
  return rows.map((r) => ({
    userId: r.user_id,
    name: r.name ?? r.email,
    email: r.email,
  }));
}

// The server checks the colleague's organization again; it works for one who
// never linked anything.
export async function addPerson(
  userId: string,
  projectId: string,
  colleagueUserId: string,
) {
  const person = await requireProjectPerson(userId);
  await assertNotHidden(projectId);
  const detail = await viaEngine(() => getSubject(person.claim, projectId));
  const [org] = await prisma.$queryRaw<{ org_id: string }[]>`
    SELECT org_id FROM (${PERSON_ORG_SQL}) o WHERE user_id = ${colleagueUserId}`;
  if (!org || org.org_id !== detail.org_id)
    throw new ProjectRefusedError("other_organization");
  const colleague = await ensurePerson(colleagueUserId, new Date());
  if (colleague.orgId !== detail.org_id)
    throw new ProjectRefusedError("other_organization");
  await viaEngine(() =>
    addSubjectMember(person.claim, projectId, colleague.id),
  );
  return { personId: colleague.id };
}

// Undo of a removal: the same person, by their engine id.
export async function restorePerson(
  userId: string,
  projectId: string,
  personId: string,
) {
  const removed = await prisma.enginePerson.findFirst({
    where: { id: personId, retiredAt: null },
    select: { userId: true },
  });
  if (!removed) throw new ProjectUnavailableError();
  return await addPerson(userId, projectId, removed.userId);
}

// At once; Undo adds the person again.
export async function removePerson(
  userId: string,
  projectId: string,
  personId: string,
) {
  const person = await requireProjectPerson(userId);
  await viaEngine(() => removeSubjectMember(person.claim, projectId, personId));
}

// What the person added stays, unless they take it out too. Their items are
// only taken out once the engine has accepted that they left.
export async function leaveProject(
  userId: string,
  projectId: string,
  { takeOut }: { takeOut: boolean },
) {
  const person = await requireProjectPerson(userId);
  await viaEngine(() => getSubject(person.claim, projectId));
  await viaEngine(() =>
    removeSubjectMember(person.claim, projectId, person.personId),
  );
  if (takeOut) {
    const at = new Date();
    await prisma.projectItem.updateMany({
      where: { projectId, personId: person.personId, hiddenAt: null },
      data: {
        hiddenAt: at,
        removeAt: at,
        removedBy: person.personId,
        tries: 0,
      },
    });
  }
}

// Hidden for everybody now; the engine is told when the minute is over, so
// Undo loses nothing. The attachments of an email go with it.
export async function removeItem(
  userId: string,
  projectId: string,
  itemId: string,
  now = new Date(),
) {
  const person = await requireProjectPerson(userId);
  const detail = await viaEngine(() => getSubject(person.claim, projectId));
  const row = await prisma.projectItem.findFirst({
    where: {
      projectId,
      hiddenAt: null,
      OR: [{ shareId: itemId }, { id: itemId }],
    },
  });
  const mayRemove =
    row &&
    (row.personId === person.personId || detail.owner_id === person.personId);
  if (!row || !mayRemove) throw new ProjectUnavailableError();
  // A row that has no share yet is hidden too, never deleted: a worker may be
  // asking for its share right now, and the removal then finishes it.
  const removeAt = row.shareId ? new Date(now.getTime() + UNDO_MS) : now;
  const { count: hiddenNow } = await prisma.projectItem.updateMany({
    where: { id: row.id, hiddenAt: null },
    data: { hiddenAt: now, removeAt, removedBy: person.personId, tries: 0 },
  });
  // A second click that came after the first one: nothing more to do.
  if (hiddenNow === 0) throw new ProjectUnavailableError();
  // A failed earlier removal is forgotten: this one is a new try.
  await prisma.projectItem.updateMany({
    where: {
      failReason: "removal_failed",
      OR: [
        { id: row.id },
        ...(row.kind === "email"
          ? [
              {
                projectId,
                personId: row.personId,
                connectionId: row.connectionId,
                itemId: { startsWith: `${row.itemId}/file/` },
              },
            ]
          : []),
      ],
    },
    data: { failReason: null },
  });
  if (row.kind === "email") {
    await prisma.projectItem.updateMany({
      where: {
        projectId,
        personId: row.personId,
        connectionId: row.connectionId,
        itemId: { startsWith: `${row.itemId}/file/` },
        hiddenAt: null,
      },
      data: { hiddenAt: now, removeAt, removedBy: person.personId, tries: 0 },
    });
  }
  return { undoId: row.shareId ? row.id : null };
}

// Refused once the worker has the item or the minute is over; the answer says so.
export async function undoRemoveItem(
  userId: string,
  projectId: string,
  rowId: string,
  now?: Date,
) {
  const person = await requireProjectPerson(userId);
  await viaEngine(() => getSubject(person.claim, projectId));
  const at = now ?? new Date();
  const row = await prisma.projectItem.findFirst({
    where: { id: rowId, projectId, removedBy: person.personId },
  });
  if (!row?.hiddenAt) return { restored: false };
  const { count } = await prisma.projectItem.updateMany({
    where: {
      projectId,
      personId: row.personId,
      connectionId: row.connectionId,
      removedBy: person.personId,
      removeAt: { gt: at },
      OR: [
        { id: row.id },
        {
          itemId: { startsWith: `${row.itemId}/file/` },
          kind: "file",
          // only what went out together with the email
          hiddenAt: row.hiddenAt,
        },
      ],
      AND: [{ OR: [{ leaseUntil: null }, { leaseUntil: { lt: at } }] }],
    },
    data: { hiddenAt: null, removeAt: null, removedBy: null },
  });
  return { restored: count > 0 };
}

export async function deleteProject(
  userId: string,
  projectId: string,
  now = new Date(),
) {
  const person = await requireProjectPerson(userId);
  const detail = await viaEngine(() => getSubject(person.claim, projectId));
  if (detail.owner_id !== person.personId) throw new ProjectUnavailableError();
  await prisma.projectHidden.upsert({
    where: { projectId },
    create: {
      projectId,
      personId: person.personId,
      removeAt: new Date(now.getTime() + UNDO_MS),
    },
    update: {},
  });
}

export async function undoDeleteProject(
  userId: string,
  projectId: string,
  now = new Date(),
) {
  const person = await requireProjectPerson(userId);
  const { count } = await prisma.projectHidden.deleteMany({
    where: { projectId, personId: person.personId, removeAt: { gt: now } },
  });
  return { restored: count > 0 };
}

export async function retryItem(
  userId: string,
  projectId: string,
  rowId: string,
) {
  const person = await requireProjectPerson(userId);
  const row = await prisma.projectItem.findFirst({
    where: { id: rowId, projectId, personId: person.personId, state: "failed" },
  });
  if (!row) throw new ProjectUnavailableError();
  // A share that is still to be withdrawn is withdrawn first: nothing names it
  // once the row asks for a new one.
  if (
    row.shareId &&
    row.failReason !== "timeout" &&
    !(await dropGoneShare(row))
  )
    throw new ProjectRefusedError("share_standing", SHARE_STANDING);
  await prisma.projectItem.updateMany({
    where: { id: row.id, state: "failed" },
    data: {
      // A share that is being withdrawn is not used again.
      state: row.shareId && row.failReason === "timeout" ? "shared" : "waiting",
      shareId: row.failReason === "timeout" ? row.shareId : null,
      failReason: null,
      standingSince: null,
      tries: 0,
      createdAt: new Date(),
      nextTryAt: new Date(),
    },
  });
}

// Items this person still shares in projects they have left: what the engine
// lists as theirs, and our own rows of projects they are no longer in (for
// what a merged sign-in shared earlier).
export async function listLeftShares(userId: string) {
  const person = await requireProjectPerson(userId);
  const [mine, projects] = await Promise.all([
    viaEngine(() => sharesMine(person.claim)),
    viaEngine(() => listSubjects(person.claim)),
  ]);
  const member = new Set(projects.subjects.map((p) => p.id));
  const left = mine.copies.filter((c) => !member.has(c.subject_id));
  const rows = await prisma.projectItem.findMany({
    where: {
      personId: person.personId,
      state: "ready",
      hiddenAt: null,
      shareId: { not: null },
      projectId: { notIn: [...member] },
    },
    select: {
      shareId: true,
      title: true,
      projectId: true,
      kind: true,
      itemId: true,
    },
  });
  const titles = new Map(rows.map((r) => [r.shareId, r.title]));
  const fromEngine = left.map((c) => ({
    shareId: c.id,
    projectId: c.subject_id,
    title: titles.get(c.id) ?? "",
  }));
  const known = new Set(fromEngine.map((c) => c.shareId));
  const fromRows = rows
    .filter(
      (r) => r.shareId && !known.has(r.shareId) && !r.itemId.includes("/file/"),
    )
    .map((r) => ({
      shareId: r.shareId as string,
      projectId: r.projectId,
      title: r.title ?? "",
    }));
  return [...fromEngine, ...fromRows];
}

export async function removeLeftShare(userId: string, shareId: string) {
  const person = await requireProjectPerson(userId);
  const [mine, projects] = await Promise.all([
    viaEngine(() => sharesMine(person.claim)),
    viaEngine(() => listSubjects(person.claim)),
  ]);
  if (mine.copies.some((c) => c.id === shareId)) {
    await viaEngine(() => removeShare(person.claim, shareId));
    return;
  }
  // Our own row of a project the person is no longer in: hidden at once; the
  // worker asks the engine, and the stored bytes go either way.
  const member = new Set(projects.subjects.map((p) => p.id));
  const at = new Date();
  const { count } = await prisma.projectItem.updateMany({
    where: {
      shareId,
      personId: person.personId,
      hiddenAt: null,
      projectId: { notIn: [...member] },
    },
    data: { hiddenAt: at, removeAt: at, removedBy: person.personId, tries: 0 },
  });
  if (count === 0) throw new ProjectUnavailableError();
}

export type AddTarget =
  | { kind: "thread" | "message"; emailAccountId: string; id: string }
  | { kind: "file"; storageFileId: string };

// Puts the rows of one adding in place. Nothing is read or sent here: the
// worker does that, in order, right after.
export async function addItems(
  userId: string,
  projectId: string,
  target: AddTarget,
) {
  const person = await requireProjectPerson(userId);
  await assertNotHidden(projectId);
  await viaEngine(() => getSubject(person.claim, projectId));
  const resolved = await resolveTarget(userId, target);
  const link = await ensureEngineConnection({
    source: resolved.source,
    sourceRowId: resolved.sourceRowId,
  });
  if (!link || link.userId !== userId) throw new ProjectUnavailableError();
  const data = resolved.itemIds.map((itemId) => ({
    personId: person.personId,
    projectId,
    connectionId: link.connectionId,
    itemId,
    source: resolved.source,
    kind: resolved.kind,
  }));
  // An item removed a moment ago is brought back, while its minute lasts,
  // with the attachments that went with it.
  const at = new Date();
  const hidden = await prisma.projectItem.findMany({
    where: {
      personId: person.personId,
      projectId,
      connectionId: link.connectionId,
      itemId: { in: resolved.itemIds },
      hiddenAt: { not: null },
      removeAt: { gt: at },
      OR: [{ leaseUntil: null }, { leaseUntil: { lt: at } }],
    },
  });
  let restoredCount = 0;
  const restoredRowIds: string[] = [];
  for (const row of hidden) {
    try {
      const { count: back } = await prisma.projectItem.updateMany({
        where: {
          projectId,
          personId: row.personId,
          connectionId: row.connectionId,
          removeAt: { gt: at },
          hiddenAt: row.hiddenAt,
          OR: [
            { id: row.id },
            { itemId: { startsWith: `${row.itemId}/file/` }, kind: "file" },
          ],
          AND: [{ OR: [{ leaseUntil: null }, { leaseUntil: { lt: at } }] }],
        },
        data: { hiddenAt: null, removeAt: null, removedBy: null },
      });
      restoredCount += back > 0 ? 1 : 0;
      if (back > 0) restoredRowIds.push(row.id);
    } catch (error) {
      // Another click added the same item first: it is already added.
      if (!isUniqueViolation(error)) throw error;
    }
  }
  const made = await prisma.projectItem.createManyAndReturn({
    data,
    skipDuplicates: true,
    select: { id: true },
  });
  const added = made.length + restoredCount;
  return {
    added,
    known: Math.max(data.length - added, 0),
    itemIds: resolved.itemIds,
    // Only the rows this adding made or brought back: what was in the project
    // before is not theirs to take out again.
    rowIds: [...made.map((row) => row.id), ...restoredRowIds],
  };
}

// Takes out what one adding put in. A row that is already gone is no error.
export async function undoAddItems(
  userId: string,
  projectId: string,
  rowIds: string[],
) {
  // A person who is no longer in the project is told so, not given a silent
  // "done" for rows that stay shared.
  const person = await requireProjectPerson(userId);
  await viaEngine(() => getSubject(person.claim, projectId));
  let failure: unknown;
  for (const rowId of rowIds) {
    try {
      await removeItem(userId, projectId, rowId);
    } catch (error) {
      // One row that fails does not keep the others in.
      if (!(error instanceof ProjectUnavailableError)) failure ??= error;
    }
  }
  if (failure) throw failure;
}

async function resolveTarget(userId: string, target: AddTarget) {
  const addable = addableSources();
  if (target.kind === "file") {
    const file = await prisma.storageFile.findFirst({
      where: {
        id: target.storageFileId,
        deletedAt: null,
        emailAccount: { userId },
      },
    });
    if (!file) throw new ProjectUnavailableError();
    const source = fileSource(file.source);
    const sourceRowId =
      source === "raven_drive" ? file.emailAccountId : file.driveConnectionId;
    if (!source || !sourceRowId || !addable.includes(source))
      throw new ProjectRefusedError("not_supported");
    return {
      source,
      sourceRowId,
      kind: "file" as const,
      itemIds: [file.fileId],
    };
  }
  const account = await prisma.emailAccount.findFirst({
    where: {
      id: target.emailAccountId,
      userId,
      account: { provider: { in: ["google", "microsoft"] } },
    },
    select: { id: true, account: { select: { provider: true } } },
  });
  const source: EngineSource =
    account?.account.provider === "google" ? "gmail" : "microsoft_mail";
  if (!account || !addable.includes(source))
    throw new ProjectRefusedError("not_supported");
  const itemIds =
    target.kind === "thread"
      ? source === "gmail"
        ? await keptMessagesOfThread(account.id, target.id)
        : await keptMessagesOfConversation(account.id, target.id)
      : [target.id];
  return {
    source,
    sourceRowId: account.id,
    kind: "email" as const,
    itemIds,
  };
}

// A mailbox that is busy with its own sync answers "paused" at once: wait a
// moment and ask again, then say so instead of failing with nothing.
async function whenMailboxFree<T>(run: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await run();
    } catch (error) {
      if (!(error instanceof LocalMailSyncPausedError)) throw error;
      if (attempt >= MAILBOX_BUSY_RETRIES)
        throw new ProjectRefusedError("mailbox_busy", MAILBOX_BUSY);
      await new Promise((resolve) =>
        setTimeout(resolve, Math.min(error.retryAfterMs, 2000)),
      );
    }
  }
}

// The same for Outlook: the messages of one conversation, without drafts and
// without what lies in Deleted Items or Junk.
async function keptMessagesOfConversation(
  emailAccountId: string,
  conversationId: string,
) {
  const client = await getOutlookClientForEmail({ emailAccountId, logger });
  const ctx: GraphContext = { client, emailAccountId, priority: "current" };
  const folders = folderTree({
    client,
    emailAccountId,
    clock: createRunClock(new Date()),
  });
  const kept: string[] = [];
  let page = await whenMailboxFree(() =>
    graphGet<GraphPage>(ctx, {
      path: "/me/messages",
      select: "id,isDraft,parentFolderId",
      filter: `conversationId eq '${conversationId.replaceAll("'", "''")}'`,
      top: 50,
    }),
  );
  for (let pages = 0; ; pages++) {
    for (const m of page.value) {
      if (!m.id || m.isDraft) continue;
      const folder = await whenMailboxFree(() =>
        folders.classify(m.parentFolderId, "current"),
      );
      if (folder.keptOut) continue;
      kept.push(m.id);
    }
    const next = page["@odata.nextLink"];
    if (!isAllowedMessagesLink(next) || pages >= MAX_CONVERSATION_PAGES) break;
    page = await whenMailboxFree(() =>
      graphGet<GraphPage>(ctx, { link: next as string, top: 50 }),
    );
  }
  return kept;
}

// All the emails of a conversation, without drafts, spam or trash.
async function keptMessagesOfThread(emailAccountId: string, threadId: string) {
  const gmail = await getGmailClientForEmail({ emailAccountId, logger });
  const { data } = await gmail.users.threads.get({
    userId: "me",
    id: threadId,
    format: "minimal",
  });
  return (data.messages ?? [])
    .filter(
      (m) =>
        m.id &&
        !(m.labelIds ?? []).some((l) => ["DRAFT", "SPAM", "TRASH"].includes(l)),
    )
    .map((m) => m.id as string);
}

function fileSource(source: string): EngineSource | null {
  if (source === "raven_drive") return "raven_drive";
  if (source === "google") return "google_drive";
  if (source === "microsoft") return "onedrive";
  return null;
}
