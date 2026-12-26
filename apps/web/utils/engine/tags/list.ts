import prisma from "@/utils/prisma";
import { getEngineConfig } from "@/utils/engine/config";
import type { EngineTag } from "@/utils/engine/types";
import { listPersonTags } from "@/utils/engine/tags/apply";

// The person's tags for the picker and the filter chip, and where tags can
// come from. `enabled: false` means no chip, button or filter and no request.
export async function getTagMenu(userId: string) {
  if (!getEngineConfig()) return disabled();
  const person = await prisma.enginePerson.findFirst({
    where: { userId, retiredAt: null },
    select: { id: true },
  });
  if (!person) return disabled();
  const readers = await prisma.engineMailReader.findMany({
    where: { connection: { personId: person.id, retiredAt: null } },
    select: { after: true, connection: { select: { sourceRowId: true } } },
  });
  return {
    enabled: true as const,
    tags: await listPersonTags(userId),
    // An email conversation older than this is not in the engine.
    mailAfter: Object.fromEntries(
      readers.map((r) => [r.connection.sourceRowId, r.after.toISOString()]),
    ),
  };
}

function disabled() {
  return {
    enabled: false as const,
    tags: [] as EngineTag[],
    mailAfter: {} as Record<string, string>,
  };
}
