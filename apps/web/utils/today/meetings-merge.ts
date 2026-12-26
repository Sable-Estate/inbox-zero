import type { MeetingRow } from "@/utils/today/meetings";

/**
 * Orders meetings and keeps one copy of an event that sits in two connected
 * mailboxes: the first mailbox keeps it. Two events of one calendar that look
 * alike are both real.
 */
export function arrangeMeetings(rows: MeetingRow[]) {
  const owner = new Map<string, string>();
  return (
    [...rows]
      // Accounts answer in any order; the copy kept must not depend on it.
      .sort(
        (a, b) =>
          a.emailAccountId.localeCompare(b.emailAccountId) ||
          a.id.localeCompare(b.id),
      )
      .filter((row) => {
        const key = `${row.title}|${row.start}|${row.end}`;
        const first = owner.get(key);
        if (first === undefined) owner.set(key, row.emailAccountId);
        return first === undefined || first === row.emailAccountId;
      })
      .sort(
        (a, b) =>
          Number(b.isAllDay) - Number(a.isAllDay) ||
          a.start.localeCompare(b.start) ||
          a.title.localeCompare(b.title),
      )
  );
}
