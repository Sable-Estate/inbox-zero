import prisma from "@/utils/prisma";
import { getSubject, listSubjects, search } from "@/utils/engine/client";
import { keepLiveItems } from "@/utils/engine/search";
import type { EngineClaimSubject } from "@/utils/engine/claim";
import type { ProjectKind } from "@/utils/engine/types";
import { requestLimit, viaPeople, wasStopped } from "@/utils/people/access";
import {
  getProjectPerson,
  ProjectsUnreachableError,
  ProjectUnavailableError,
} from "@/utils/projects/access";
import { listProjectsFor } from "@/utils/projects/read";
import type { PlaceKeys } from "@/utils/people/rows";

const PARALLEL = 5;

export type ProjectCopyPlace = {
  projectId: string;
  projectName: string;
  shareId: string;
};

// complete is false when the time limit or a failed call left projects unread.
export type CopyPlaces = {
  places: Map<string, ProjectCopyPlace>;
  complete: boolean;
};

export type PersonProject = {
  id: string;
  name: string;
  kind: ProjectKind;
};

// Your projects (hidden ones never) that hold an item with this person on it.
// Without an organization there are no projects at all: the answer is empty.
// All searches share one time limit: when it is over, what was found so far
// is the answer, and only when no search answered at all it can't be reached.
export async function projectsWithPerson(
  userId: string,
  subject: EngineClaimSubject,
  identities: string[],
  signal: AbortSignal = requestLimit(),
): Promise<PersonProject[]> {
  if (!identities.length || !(await getProjectPerson(userId))) return [];
  const projects = await viaPeople(() => listProjectsFor(userId, signal));
  const found: PersonProject[] = [];
  // Every link of the person, retired or not: an item of any other link is a
  // colleague's, and counts while the project is still the person's.
  const own = new Set(
    (
      await prisma.engineConnection.findMany({
        where: { personId: subject.personId },
        select: { id: true },
      })
    ).map((c) => c.id),
  );
  let answered = 0;
  for (let at = 0; at < projects.length && !signal.aborted; at += PARALLEL) {
    const results = await Promise.all(
      projects.slice(at, at + PARALLEL).map(async (project) => {
        try {
          const answer = await viaPeople(() =>
            search(
              subject,
              {
                filters: { people: [identities], project: project.id },
                limit: 20,
              },
              { signal },
            ).catch((error) => {
              if (wasStopped(error, signal)) return null;
              throw error;
            }),
          );
          if (!answer) return [];
          answered++;
          const { keptItems } = await keepLiveItems(
            userId,
            subject.personId,
            answer.items,
          );
          const live = new Set(keptItems);
          const yes = answer.items.some(
            (i) => live.has(i) || !own.has(i.connection_id),
          );
          return yes
            ? [{ id: project.id, name: project.name, kind: project.kind }]
            : [];
        } catch (error) {
          // Left or deleted a moment ago: no row, and the others still show.
          if (error instanceof ProjectUnavailableError) {
            answered++;
            return [];
          }
          throw error;
        }
      }),
    );
    found.push(...results.flat());
  }
  if (signal.aborted && projects.length && !answered)
    throw new ProjectsUnreachableError();
  return found;
}

// Where the wanted copies stand in the projects the person still has: by the
// engine's connection and item, as the timeline names them. Shares the
// request's limit: when it is over, the places found so far, and complete says
// they are not all. A mail in two projects stands in the first by name, then
// id. Projects that hold a wanted key by our own records are read first, and
// the scan stops as soon as every standing copy has its place; the person's
// own items (originals) are named only when found on the way.
export async function copyPlacesOf(
  userId: string,
  keys: PlaceKeys,
  signal: AbortSignal = requestLimit(),
): Promise<CopyPlaces> {
  const places = new Map<string, ProjectCopyPlace>();
  let complete = true;
  const person = await getProjectPerson(userId);
  if (!person) return { places, complete };
  const listed = await viaPeople(() =>
    listSubjects(person.claim, { signal }).catch((error) => {
      if (wasStopped(error, signal)) return null;
      throw error;
    }),
  );
  if (!listed) return { places, complete: false };
  const wanted = new Set([...keys.standing, ...keys.originals]);
  const needed = new Set(keys.standing);
  const { subjects } = listed;
  const hidden = await prisma.projectHidden.findMany({
    where: { projectId: { in: subjects.map((s) => s.id) } },
    select: { projectId: true },
  });
  const hiddenIds = new Set(hidden.map((h) => h.projectId));
  const unhidden = subjects.filter((s) => !hiddenIds.has(s.id));
  const named = await projectsHolding(
    [...keys.standing, ...keys.originals],
    unhidden.map((s) => s.id),
  );
  const visible = unhidden.sort(
    (a, b) =>
      Number(named.has(b.id)) - Number(named.has(a.id)) ||
      a.name.localeCompare(b.name) ||
      a.id.localeCompare(b.id),
  );
  // The projects our own records name are all read before the scan may stop,
  // so the person's own items get their project name on the way.
  const priority = visible.filter((s) => named.has(s.id)).length;
  let at = 0;
  for (
    ;
    at < visible.length &&
    !signal.aborted &&
    (at < priority || !allFound(needed, places));
    at += PARALLEL
  ) {
    await Promise.all(
      visible.slice(at, at + PARALLEL).map(async (subject) => {
        let detail: Awaited<ReturnType<typeof getSubject>> | null;
        try {
          detail = await viaPeople(() =>
            getSubject(person.claim, subject.id, { signal }).catch((error) => {
              if (wasStopped(error, signal)) return null;
              throw error;
            }),
          );
        } catch (error) {
          if (error instanceof ProjectUnavailableError) return;
          // One project that fails keeps the places the others gave.
          if (error instanceof ProjectsUnreachableError) {
            complete = false;
            return;
          }
          throw error;
        }
        if (!detail) {
          complete = false;
          return;
        }
        const here = detail.copies.filter((c) =>
          wanted.has(`${c.connection_id}|${c.item_id}`),
        );
        if (!here.length) return;
        // Only copies that are ready here: the project page opens no other.
        const ready = await prisma.projectItem.findMany({
          where: {
            projectId: subject.id,
            hiddenAt: null,
            state: "ready",
            shareId: { in: here.map((c) => c.id) },
          },
          select: { shareId: true },
        });
        const readyIds = new Set(ready.map((r) => r.shareId));
        for (const copy of here)
          if (readyIds.has(copy.id)) {
            const key = `${copy.connection_id}|${copy.item_id}`;
            const place = {
              projectId: subject.id,
              projectName: subject.name,
              shareId: copy.id,
            };
            const held = places.get(key);
            if (!held || placeBefore(place, held)) places.set(key, place);
          }
      }),
    );
  }
  if (at < visible.length && !allFound(needed, places)) complete = false;
  return { places, complete };
}

function allFound(needed: Set<string>, places: Map<string, unknown>) {
  return [...needed].every((k) => places.has(k));
}

// Projects where our own records hold one of these items as ready.
async function projectsHolding(keys: string[], visibleIds: string[]) {
  if (!keys.length) return new Set<string>();
  const pairs = keys.map((key) => {
    const at = key.indexOf("|");
    return { connectionId: key.slice(0, at), itemId: key.slice(at + 1) };
  });
  const held = await prisma.projectItem.findMany({
    where: {
      projectId: { in: visibleIds },
      OR: pairs,
      hiddenAt: null,
      state: "ready",
    },
    select: { projectId: true },
  });
  return new Set(held.map((h) => h.projectId));
}

function placeBefore(a: ProjectCopyPlace, b: ProjectCopyPlace) {
  return (
    (a.projectName.localeCompare(b.projectName) ||
      a.projectId.localeCompare(b.projectId)) < 0
  );
}
