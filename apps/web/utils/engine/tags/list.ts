import prisma from "@/utils/prisma";
import { getEngineConfig } from "@/utils/engine/config";
import { listPersonTags } from "@/utils/engine/tags/apply";
import { isForbidden } from "@/utils/engine/tags/read";
import type { EngineTag } from "@/utils/engine/types";

// The person's tags for the picker and the filter chip, and where tags can
// come from. `enabled: false` means no chip, button or filter and no request:
// the engine is off, or nothing of the person has gone to it yet.
export async function getTagMenu(userId: string) {
  if (!getEngineConfig()) return disabled();
  const person = await prisma.enginePerson.findFirst({
    where: { userId, retiredAt: null },
    select: { id: true },
  });
  if (!person) return disabled();
  const isIndexed = {
    OR: [
      { lastFullListAt: { not: null } },
      { mailItems: { some: { version: { not: null } } } },
    ],
  };
  const indexed = await prisma.engineConnection.findFirst({
    where: { personId: person.id, retiredAt: null, ...isIndexed },
    select: { id: true },
  });
  if (!indexed) return disabled();
  const readers = await prisma.engineMailReader.findMany({
    where: {
      connection: { personId: person.id, retiredAt: null, ...isIndexed },
    },
    select: { after: true, connection: { select: { sourceRowId: true } } },
  });
  // The controls stay when the engine does not answer: what waits to be sent
  // is still shown, and a press is still kept.
  let stale = false;
  let tags: EngineTag[] = [];
  try {
    tags = await listPersonTags(userId);
  } catch (error) {
    if (isForbidden(error)) return disabled();
    stale = true;
  }
  return {
    enabled: true as const,
    stale,
    tags,
    // An email conversation older than this is not in the engine.
    mailAfter: Object.fromEntries(
      readers.map((r) => [r.connection.sourceRowId, r.after.toISOString()]),
    ),
  };
}

function disabled() {
  return {
    enabled: false as const,
    stale: false,
    tags: [] as EngineTag[],
    mailAfter: {} as Record<string, string>,
  };
}
