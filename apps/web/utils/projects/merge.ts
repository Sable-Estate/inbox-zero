import type { PrismaPromise } from "@/generated/prisma/client";
import prisma from "@/utils/prisma";
import {
  addSubjectMember,
  getSubject,
  listSubjects,
  updateSubject,
} from "@/utils/engine/client";
import { getEngineConfig } from "@/utils/engine/config";
import { personRetirementOperations } from "@/utils/engine/identity";
import { ProjectRefusedError, viaEngine } from "@/utils/projects/access";

// Before the old sign-in's user is deleted by a full merge: what the old one
// was part of must not be lost. The engine is told what can be repeated safely
// (joining a project twice is harmless); the changes of our own rows are
// returned, to go into the one transaction of the merge, so a merge that fails
// leaves everything as it was.
// - Only the old one known to the engine, or the survivor still alone (no
//   organization yet): the old person moves over to the survivor.
// - Both known in one organization: the survivor joins the old one's projects,
//   becomes owner where the old one was, and the old one leaves.
export async function prepareProjectsForMerge({
  sourceUserId,
  targetUserId,
}: {
  sourceUserId: string;
  targetUserId: string;
}): Promise<PrismaPromise<unknown>[]> {
  if (!getEngineConfig()) return [];
  const source = await prisma.enginePerson.findFirst({
    where: { userId: sourceUserId, retiredAt: null },
  });
  if (!source) return [];
  const target = await prisma.enginePerson.findFirst({
    where: { userId: targetUserId, retiredAt: null },
  });
  const now = new Date();

  if (!target) return [moveToUser(source.id, targetUserId)];
  // The survivor has no projects without an organization: the old one's person
  // takes their place.
  if (target.orgId.startsWith("private-")) {
    return [
      ...personRetirementOperations(target.id, now, "person_left"),
      moveToUser(source.id, targetUserId),
    ];
  }

  const claim = { personId: source.id, orgId: source.orgId };
  if (target.orgId !== source.orgId) {
    // Colleagues of two organizations cannot be in one project.
    const { subjects } = await viaEngine(() => listSubjects(claim));
    if (subjects.length > 0)
      throw new ProjectRefusedError("other_organization");
    return personRetirementOperations(source.id, now, "person_left");
  }

  const { subjects } = await viaEngine(() => listSubjects(claim));
  for (const subject of subjects) {
    await viaEngine(() => addSubjectMember(claim, subject.id, target.id));
    if (subject.owner_id === source.id) {
      await viaEngine(() =>
        updateSubject(claim, subject.id, { owner_id: target.id }),
      );
    }
    // The answer shows that the person really is in it now.
    await viaEngine(() => getSubject(claim, subject.id));
  }
  return [
    prisma.projectItem.updateMany({
      where: { personId: source.id },
      data: { personId: target.id },
    }),
    ...personRetirementOperations(source.id, now, "person_left"),
  ];
}

function moveToUser(personId: string, userId: string) {
  return prisma.enginePerson.updateMany({
    where: { id: personId, retiredAt: null },
    data: { userId },
  });
}
