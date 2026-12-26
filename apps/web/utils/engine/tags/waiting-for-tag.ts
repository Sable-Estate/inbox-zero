import prisma from "@/utils/prisma";

// The presses of one tag that have not gone to the engine yet, for item places
// (files, conversations): a filter must agree with the chips, which show them.
// "on" adds an item; "off" and "suggested" mean it has no accepted use.
export async function waitingItemsOfTag(userId: string, tagId: string) {
  const person = await prisma.enginePerson.findFirst({
    where: { userId, retiredAt: null },
    select: { id: true },
  });
  const rows = person
    ? await prisma.engineTagChange.findMany({
        where: { personId: person.id, tagId, refKind: "item" },
        select: { connectionId: true, ref: true, state: true },
        take: 10_000,
      })
    : [];
  return {
    on: rows.filter((r) => r.state === "on"),
    notOn: new Set(
      rows
        .filter((r) => r.state !== "on")
        .map((r) => `${r.connectionId}|${r.ref}`),
    ),
  };
}
