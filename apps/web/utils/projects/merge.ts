import type { PrismaPromise } from "@/generated/prisma/client";
import prisma from "@/utils/prisma";
import {
  addSubjectMember,
  getSubject,
  listSubjects,
  updateSubject,
} from "@/utils/engine/client";
import { getEngineConfig } from "@/utils/engine/config";
import {
  PERSON_ORG_SQL,
  personRetirementOperations,
} from "@/utils/engine/identity";
import { ProjectRefusedError, viaEngine } from "@/utils/projects/access";

// Before the old sign-in's user is deleted by a full merge: what the old one
// was part of must not be lost. The engine is told what can be repeated safely
// (joining a project twice is harmless); the changes of our own rows are
// returned, to go into the one transaction of the merge, so a merge that fails
// leaves everything as it was.
// All the old user's persons (also the retired ones, whose shares the engine
// keeps) are handed to the survivor: a person whose user is gone is erased by
// the sweep, and merging is not deleting.
// - Only the old one known to the engine, or the survivor still without
//   projects: the old person takes the survivor's place.
// - Both known in one organization: the survivor joins the old one's projects,
//   becomes owner where the old one was, and the old one leaves.
// - Two organizations: refused while the old one has projects.
export async function prepareProjectsForMerge({
  sourceUserId,
  targetUserId,
}: {
  sourceUserId: string;
  targetUserId: string;
}): Promise<PrismaPromise<unknown>[]> {
  if (!getEngineConfig()) return [];
  const persons = await prisma.enginePerson.findMany({
    where: { userId: sourceUserId },
  });
  if (persons.length === 0) return [];
  const handOver = prisma.enginePerson.updateMany({
    where: { userId: sourceUserId },
    data: { userId: targetUserId },
  });
  const source = persons.find((p) => !p.retiredAt);
  if (!source) return [handOver];

  const target = await prisma.enginePerson.findFirst({
    where: { userId: targetUserId, retiredAt: null },
  });
  // The survivor's organization as the memberships say it, whatever the
  // person row still says.
  const [targetOrg] = await prisma.$queryRaw<{ org_id: string }[]>`
    SELECT org_id FROM (${PERSON_ORG_SQL}) o WHERE user_id = ${targetUserId}`;
  const now = new Date();
  const claim = { personId: source.id, orgId: source.orgId };

  if (targetOrg && targetOrg.org_id !== source.orgId) {
    // Colleagues of two organizations cannot be in one project.
    const { subjects } = await viaEngine(() => listSubjects(claim));
    if (subjects.length > 0)
      throw new ProjectRefusedError("other_organization");
    return [
      ...personRetirementOperations(source.id, now, "person_left"),
      handOver,
    ];
  }

  // The survivor has no projects of their own to keep: the old person takes
  // their place.
  if (!target || target.orgId !== source.orgId) {
    return [
      ...(target
        ? personRetirementOperations(target.id, now, "person_left")
        : []),
      handOver,
    ];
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
    prisma.projectHidden.updateMany({
      where: { personId: source.id },
      data: { personId: target.id },
    }),
    ...personRetirementOperations(source.id, now, "person_left"),
    handOver,
  ];
}
