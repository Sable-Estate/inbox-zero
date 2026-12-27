import type { ProjectItem } from "@/generated/prisma/client";
import prisma from "@/utils/prisma";
import { getSubject, listSubjects } from "@/utils/engine/client";
import type { ProjectKind } from "@/utils/engine/types";
import {
  ProjectUnavailableError,
  requireProjectPerson,
  viaEngine,
} from "@/utils/projects/access";

const LIST_PARALLEL = 5;

export type ProjectListEntry = {
  id: string;
  name: string;
  kind: ProjectKind;
  archived: boolean;
  items: number;
};

export type ProjectItemView = {
  id: string; // the share id once there is one; else the row id
  kind: "email" | "file";
  title: string;
  threadId: string | null;
  sentAt: string | null;
  mime: string | null;
  size: number | null;
  // null: the person is gone; the page says "Former colleague" in its language.
  sharedBy: { personId: string; name: string | null };
  mine: boolean;
  state: "ready" | "adding" | "failed";
  failReason: string | null;
  openInEmails: { emailAccountId: string; messageId: string } | null;
  parentOf: string | null;
  // The provider's own id of what the person added; only for their own items.
  itemRef: string | null;
};

export type ProjectView = {
  id: string;
  name: string;
  kind: ProjectKind;
  archived: boolean;
  meId: string;
  ownerId: string | null;
  needsOwner: boolean;
  members: { personId: string; name: string | null; role: string }[];
  items: ProjectItemView[];
  correspondents: { address: string; name: string | null }[];
};

export async function listProjectsFor(userId: string, signal?: AbortSignal) {
  const person = await requireProjectPerson(userId);
  const { subjects } = await viaEngine(() =>
    listSubjects(person.claim, { signal }),
  );
  const hidden = await prisma.projectHidden.findMany({
    where: { projectId: { in: subjects.map((s) => s.id) } },
    select: { projectId: true },
  });
  const hiddenIds = new Set(hidden.map((h) => h.projectId));
  const visible = subjects.filter((s) => !hiddenIds.has(s.id));
  // The count is the size of the set the page shows, so the two never differ.
  const countOf = new Map<string, number>();
  for (let at = 0; at < visible.length; at += LIST_PARALLEL) {
    await Promise.all(
      visible.slice(at, at + LIST_PARALLEL).map(async (s) => {
        try {
          const detail = await viaEngine(() =>
            getSubject(person.claim, s.id, { signal }),
          );
          const set = await visibleSet(person.personId, s.id, detail);
          countOf.set(s.id, set.mine.length + set.shown.length);
        } catch (error) {
          if (!(error instanceof ProjectUnavailableError)) throw error;
        }
      }),
    );
  }
  return visible.map(
    (s): ProjectListEntry => ({
      id: s.id,
      name: s.name,
      kind: s.type,
      archived: s.archived,
      items: countOf.get(s.id) ?? 0,
    }),
  );
}

// The one access function: every read of a project, an item or a file's bytes
// asks the engine for the project as the signed-in person first, and shows only
// copies that answer names, that are ready here and not hidden.
export async function openProject(userId: string, projectId: string) {
  const person = await requireProjectPerson(userId);
  const detail = await viaEngine(() => getSubject(person.claim, projectId));
  const hidden = await prisma.projectHidden.findUnique({
    where: { projectId },
  });
  if (hidden) throw new ProjectUnavailableError();
  const shareIds = detail.copies.map((c) => c.id);
  const rows = await prisma.projectItem.findMany({
    where: { projectId, hiddenAt: null, shareId: { in: shareIds } },
  });
  return { person, detail, rows };
}

export async function readProject(
  userId: string,
  projectId: string,
  options: { correspondentsNewestFirst?: boolean } = {},
): Promise<ProjectView> {
  const { person, detail, rows } = await openProject(userId, projectId);
  const shared = new Map(detail.copies.map((c) => [c.id, c]));
  const { mine, shown, copies } = await visibleSet(
    person.personId,
    projectId,
    detail,
    rows,
  );
  const readyRows = shown;

  const names = await personNames([
    ...detail.members.map((m) => m.person_id),
    ...readyRows.map((r) => r.personId),
  ]);
  const nameOf = (id: string) => names.get(id) ?? null;
  const connections = await prisma.engineConnection.findMany({
    where: {
      id: { in: [...new Set(rows.concat(mine).map((r) => r.connectionId))] },
      retiredAt: null,
      personId: person.personId,
      source: { in: ["gmail", "microsoft_mail"] },
    },
    select: { id: true, sourceRowId: true },
  });
  const accountOf = new Map(connections.map((c) => [c.id, c.sourceRowId]));

  const view = (
    row: (typeof rows)[number],
    state: ProjectItemView["state"],
  ): ProjectItemView => {
    const isMine = row.personId === person.personId;
    const emailAccountId = accountOf.get(row.connectionId);
    return {
      id: row.shareId ?? row.id,
      kind: row.kind === "file" ? "file" : "email",
      title: row.title ?? "",
      threadId: row.threadId,
      sentAt:
        row.sentAt?.toISOString() ??
        shared.get(row.shareId ?? "")?.shared_at ??
        null,
      mime: row.mime,
      size: row.size === null ? null : Number(row.size),
      sharedBy: { personId: row.personId, name: nameOf(row.personId) },
      mine: isMine,
      state,
      failReason: row.failReason,
      openInEmails:
        isMine &&
        emailAccountId &&
        (row.source === "gmail" || row.source === "microsoft_mail")
          ? {
              emailAccountId,
              messageId: row.itemId.split("/file/")[0],
            }
          : null,
      itemRef: isMine ? row.itemId : null,
      parentOf: row.itemId.includes("/file/")
        ? row.itemId.split("/file/")[0]
        : null,
    };
  };

  const items = [
    ...mine.map((r) => view(r, r.state === "failed" ? "failed" : "adding")),
    ...shown.map((r) => view(r, "ready")),
  ].sort((a, b) => (b.sentAt ?? "").localeCompare(a.sentAt ?? ""));

  const correspondents = new Map<
    string,
    { address: string; name: string | null }
  >();
  const sentAtOf = new Map(
    readyRows.map((r) => [r.shareId, r.sentAt?.getTime() ?? 0]),
  );
  const ordered = options.correspondentsNewestFirst
    ? [...copies].sort(
        (a, b) =>
          (sentAtOf.get(b.shareId) ?? 0) - (sentAtOf.get(a.shareId) ?? 0),
      )
    : copies;
  for (const c of ordered) {
    const meta = c.meta as {
      people?: { address: string; name?: string | null }[];
    };
    for (const p of meta.people ?? [])
      if (!correspondents.has(p.address))
        correspondents.set(p.address, {
          address: p.address,
          name: p.name ?? null,
        });
  }

  return {
    id: detail.id,
    name: detail.name,
    kind: detail.type,
    archived: detail.archived,
    meId: person.personId,
    ownerId: detail.owner_id,
    needsOwner: detail.needs_owner,
    members: detail.members.map((m) => ({
      personId: m.person_id,
      name: nameOf(m.person_id),
      role: m.role,
    })),
    items,
    correspondents: [...correspondents.values()],
  };
}

// What the signed-in person sees of a project: the copies the engine names that
// are ready and complete here, and their own items that are not ready yet.
async function visibleSet(
  personId: string,
  projectId: string,
  detail: Awaited<ReturnType<typeof getSubject>>,
  known?: ProjectItem[],
) {
  const rows =
    known ??
    (await prisma.projectItem.findMany({
      where: {
        projectId,
        hiddenAt: null,
        shareId: { in: detail.copies.map((c) => c.id) },
      },
    }));
  const readyRows = rows.filter((r) => r.state === "ready" && r.shareId);
  const mine = await prisma.projectItem.findMany({
    where: { projectId, personId, hiddenAt: null, state: { not: "ready" } },
  });
  const copies = await prisma.projectCopy.findMany({
    where: {
      shareId: { in: readyRows.map((r) => r.shareId as string) },
      complete: true,
    },
    select: { shareId: true, kind: true, meta: true },
  });
  const complete = new Set(copies.map((c) => c.shareId));
  return {
    rows,
    mine,
    shown: readyRows.filter((r) => complete.has(r.shareId as string)),
    copies: copies.filter((c) => c.kind === "email"),
  };
}

// An item of the project as stored here; null when it is not for this person.
export async function openCopy(
  userId: string,
  projectId: string,
  shareId: string,
) {
  const { rows } = await openProject(userId, projectId);
  const row = rows.find((r) => r.shareId === shareId && r.state === "ready");
  const copy = row
    ? await prisma.projectCopy.findFirst({
        where: { shareId, complete: true },
      })
    : null;
  if (!row || !copy) throw new ProjectUnavailableError();
  return { row, copy, visibleRows: rows };
}

export async function personNames(personIds: string[]) {
  const people = await prisma.enginePerson.findMany({
    where: { id: { in: [...new Set(personIds)] } },
    select: { id: true, userId: true },
  });
  const users = await prisma.user.findMany({
    where: { id: { in: people.map((p) => p.userId) } },
    select: { id: true, name: true, email: true },
  });
  const byUser = new Map(users.map((u) => [u.id, u.name ?? u.email]));
  return new Map(people.map((p) => [p.id, byUser.get(p.userId) ?? null]));
}
