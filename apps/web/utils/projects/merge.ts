import type { Prisma } from "@/generated/prisma/client";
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
import { finishAddsOf, finishRemovalsOfLeaver } from "@/utils/projects/worker";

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
}): Promise<Prisma.PrismaPromise<unknown>[]> {
  const persons = await prisma.enginePerson.findMany({
    where: { userId: sourceUserId },
  });
  const handOver = prisma.enginePerson.updateMany({
    where: { userId: sourceUserId },
    data: { userId: targetUserId },
  });
  const source = persons.find((p) => !p.retiredAt);
  const target = await prisma.enginePerson.findFirst({
    where: { userId: targetUserId, retiredAt: null },
  });

  // With the engine off nothing can be asked or told: the persons are only
  // handed over, which two active ones for one user would not allow.
  if (!getEngineConfig()) {
    if (persons.length === 0) return [];
    if (source && target)
      throw new ProjectRefusedError("merge_blocked", MERGE_ENGINE_OFF);
    return [handOver];
  }

  // After the merge the survivor has the memberships of both, and the earliest
  // one decides the organization.
  const after = await earliestOrganization({
    userIds: [sourceUserId, targetUserId],
  });
  if (target && !isPrivate(target.orgId) && target.orgId !== after)
    await refuseWhenProjects(target);
  if (persons.length === 0) return [];
  if (!source) return [handOver];
  if (source.orgId !== after) await refuseWhenProjects(source);

  const now = new Date();
  // Nothing to keep in a project: the old one only leaves.
  if (source.orgId !== after) {
    if ((await finishAddsOf(source.id)) === "later")
      throw new ProjectRefusedError("merge_blocked", MERGE_ADDING);
    await settleBeforeLeaving(source.id);
    return [
      ...personRetirementOperations(source.id, now, "person_left"),
      handOver,
    ];
  }

  // The survivor has no projects of their own to keep: the old person takes
  // their place.
  if (!target || target.orgId !== source.orgId) {
    if (target) {
      if ((await finishAddsOf(target.id)) === "later")
        throw new ProjectRefusedError("merge_blocked", MERGE_ADDING);
      await settleBeforeLeaving(target.id);
    }
    return [
      ...(target
        ? personRetirementOperations(target.id, now, "person_left")
        : []),
      handOver,
    ];
  }

  if ((await finishAddsOf(source.id)) === "later")
    throw new ProjectRefusedError("merge_blocked", MERGE_ADDING);
  await settleBeforeLeaving(source.id);
  const claim = { personId: source.id, orgId: source.orgId };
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
    // Added between the finishing above and this commit: its content would be
    // read through a connection that is retired here, so it ends with its
    // reason. Its share is withdrawn by the worker as the person who made it.
    prisma.projectItem.updateMany({
      where: {
        personId: source.id,
        hiddenAt: null,
        state: { in: ["waiting", "shared"] },
      },
      data: { state: "failed", failReason: "unlinked" },
    }),
    prisma.projectItem.updateMany({
      where: { personId: source.id },
      data: { personId: target.id },
    }),
    prisma.projectItem.updateMany({
      where: { removedBy: source.id },
      data: { removedBy: target.id },
    }),
    prisma.projectHidden.updateMany({
      where: { personId: source.id },
      data: { personId: target.id },
    }),
    ...personRetirementOperations(source.id, now, "person_left"),
    handOver,
  ];
}

// A mailbox that moves to another sign-in takes its organization membership
// with it. Refused when either sign-in would lose the organization of a
// person who has projects.
export async function assertPartialReassignSafe({
  sourceUserId,
  targetUserId,
  emailAccountId,
}: {
  sourceUserId: string;
  targetUserId: string;
  emailAccountId: string;
}) {
  if (!getEngineConfig()) return;
  const [sourceAccounts, targetAccounts] = await Promise.all([
    prisma.emailAccount.findMany({
      where: { userId: sourceUserId, id: { not: emailAccountId } },
      select: { id: true },
    }),
    prisma.emailAccount.findMany({
      where: { userId: targetUserId },
      select: { id: true },
    }),
  ]);
  const checks = [
    { userId: sourceUserId, ids: sourceAccounts.map((a) => a.id) },
    {
      userId: targetUserId,
      ids: [...targetAccounts.map((a) => a.id), emailAccountId],
    },
  ];
  for (const { userId, ids } of checks) {
    const person = await prisma.enginePerson.findFirst({
      where: { userId, retiredAt: null },
    });
    if (!person || isPrivate(person.orgId)) continue;
    const after = await earliestOrganization({ emailAccountIds: ids });
    if (after !== person.orgId) await refuseWhenProjects(person);
  }
}

async function refuseWhenProjects(person: { id: string; orgId: string }) {
  const { subjects } = await viaEngine(() =>
    listSubjects({ personId: person.id, orgId: person.orgId }),
  );
  if (subjects.length > 0)
    throw new ProjectRefusedError("merge_blocked", MERGE_BLOCKED);
}

async function earliestOrganization(
  where: { userIds: string[] } | { emailAccountIds: string[] },
) {
  const rows =
    "userIds" in where
      ? await prisma.$queryRaw<{ org_id: string }[]>`
          SELECT m."organizationId" AS org_id FROM "Member" m
          JOIN "EmailAccount" ea ON ea.id = m."emailAccountId"
          WHERE ea."userId" = ANY(${where.userIds}::text[])
          ORDER BY m."createdAt" LIMIT 1`
      : await prisma.$queryRaw<{ org_id: string }[]>`
          SELECT m."organizationId" AS org_id FROM "Member" m
          WHERE m."emailAccountId" = ANY(${where.emailAccountIds}::text[])
          ORDER BY m."createdAt" LIMIT 1`;
  return rows[0]?.org_id ?? null;
}

function isPrivate(orgId: string) {
  return orgId.startsWith("private-");
}

const MERGE_BLOCKED =
  "These sign-ins can't be joined: it would take someone out of the organization they share projects in. Leave or hand over those projects first.";
const MERGE_ENGINE_OFF =
  "Projects are switched off, so these two sign-ins can't be joined right now.";

async function settleBeforeLeaving(personId: string) {
  if ((await finishRemovalsOfLeaver(personId)) === "later")
    throw new ProjectRefusedError("merge_blocked", MERGE_LATER);
}

const MERGE_ADDING =
  "An item is still being added to a project. Try again in a moment.";
const MERGE_LATER =
  "A deletion in a project is still being finished. Try again in a moment.";
