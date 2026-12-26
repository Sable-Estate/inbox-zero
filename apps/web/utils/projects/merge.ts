import prisma from "@/utils/prisma";
import {
  addSubjectMember,
  getSubject,
  listSubjects,
  updateSubject,
} from "@/utils/engine/client";
import { getEngineConfig } from "@/utils/engine/config";
import { retirePerson } from "@/utils/engine/identity";
import { viaEngine } from "@/utils/projects/access";

// Before the old sign-in's user is deleted by a full merge: what the old one
// was part of must not be lost. Only the old one known to the engine: its
// person moves over. Both known: the remaining person joins the old one's
// projects (owner where the old one was) and the old one leaves.
export async function carryProjectsOver({
  sourceUserId,
  targetUserId,
}: {
  sourceUserId: string;
  targetUserId: string;
}) {
  if (!getEngineConfig()) return;
  const source = await prisma.enginePerson.findFirst({
    where: { userId: sourceUserId, retiredAt: null },
  });
  if (!source) return;
  const target = await prisma.enginePerson.findFirst({
    where: { userId: targetUserId, retiredAt: null },
  });
  if (!target) {
    await prisma.enginePerson.updateMany({
      where: { id: source.id, retiredAt: null },
      data: { userId: targetUserId },
    });
    return;
  }

  const claim = { personId: source.id, orgId: source.orgId };
  const { subjects } = await viaEngine(() => listSubjects(claim));
  for (const subject of subjects) {
    if (target.orgId !== subject.org_id) continue;
    await viaEngine(() => addSubjectMember(claim, subject.id, target.id));
    if (subject.owner_id === source.id) {
      await viaEngine(() =>
        updateSubject(claim, subject.id, { owner_id: target.id }),
      );
    }
    // The answer shows that the person really is in it now.
    await viaEngine(() => getSubject(claim, subject.id));
  }
  await retirePerson(source.id, new Date(), "person_left");
}
