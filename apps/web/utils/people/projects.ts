import prisma from "@/utils/prisma";
import { getSubject, listSubjects, search } from "@/utils/engine/client";
import type { EngineClaimSubject } from "@/utils/engine/claim";
import type { ProjectKind } from "@/utils/engine/types";
import { viaPeople } from "@/utils/people/access";
import {
  getProjectPerson,
  ProjectUnavailableError,
} from "@/utils/projects/access";
import { listProjectsFor } from "@/utils/projects/read";

const PARALLEL = 5;

export type ProjectCopyPlace = {
  projectId: string;
  projectName: string;
  shareId: string;
};

export type PersonProject = {
  id: string;
  name: string;
  kind: ProjectKind;
};

// Your projects (hidden ones never) that hold an item with this person on it.
// Without an organization there are no projects at all: the answer is empty.
export async function projectsWithPerson(
  userId: string,
  subject: EngineClaimSubject,
  identities: string[],
): Promise<PersonProject[]> {
  if (!identities.length || !(await getProjectPerson(userId))) return [];
  const projects = await viaPeople(() => listProjectsFor(userId));
  const found: PersonProject[] = [];
  for (let at = 0; at < projects.length; at += PARALLEL) {
    const results = await Promise.all(
      projects.slice(at, at + PARALLEL).map(async (project) => {
        const answer = await viaPeople(() =>
          search(subject, {
            filters: { people: [identities], project: project.id },
            limit: 1,
          }),
        );
        return answer.items.length > 0
          ? [{ id: project.id, name: project.name, kind: project.kind }]
          : [];
      }),
    );
    found.push(...results.flat());
  }
  return found;
}

// Where each colleague's copy stands in the projects the person still has:
// by the engine's connection and item, as the timeline names them.
export async function copyPlacesOf(
  userId: string,
): Promise<Map<string, ProjectCopyPlace>> {
  const places = new Map<string, ProjectCopyPlace>();
  const person = await getProjectPerson(userId);
  if (!person) return places;
  const { subjects } = await viaPeople(() => listSubjects(person.claim));
  const hidden = await prisma.projectHidden.findMany({
    where: { projectId: { in: subjects.map((s) => s.id) } },
    select: { projectId: true },
  });
  const hiddenIds = new Set(hidden.map((h) => h.projectId));
  const visible = subjects.filter((s) => !hiddenIds.has(s.id));
  for (let at = 0; at < visible.length; at += PARALLEL) {
    await Promise.all(
      visible.slice(at, at + PARALLEL).map(async (subject) => {
        let detail: Awaited<ReturnType<typeof getSubject>>;
        try {
          detail = await viaPeople(() => getSubject(person.claim, subject.id));
        } catch (error) {
          if (error instanceof ProjectUnavailableError) return;
          throw error;
        }
        // Only copies that are ready here: the project page opens no other.
        const ready = await prisma.projectItem.findMany({
          where: {
            projectId: subject.id,
            hiddenAt: null,
            state: "ready",
            shareId: { in: detail.copies.map((c) => c.id) },
          },
          select: { shareId: true },
        });
        const readyIds = new Set(ready.map((r) => r.shareId));
        for (const copy of detail.copies)
          if (readyIds.has(copy.id))
            places.set(`${copy.connection_id}|${copy.item_id}`, {
              projectId: subject.id,
              projectName: subject.name,
              shareId: copy.id,
            });
      }),
    );
  }
  return places;
}
