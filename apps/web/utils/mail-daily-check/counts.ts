export const COUNT_NAMES = [
  "arrived",
  "handled",
  "waiting",
  "movedIn",
  "missed",
  "sent",
  "sentNotFound",
  "notInImap",
  "sentTwice",
  "withoutId",
  "overdue",
  "uncertain",
  "failed",
] as const;

export type CountName = (typeof COUNT_NAMES)[number];

export type Counts = Record<CountName, number>;

export type MailboxCounts = Counts & {
  /** The name of the first error, or null. */
  notChecked: string | null;
};

export const LEFT_OUT_REASONS = [
  "disconnectedEarlier",
  "noPlan",
  "noAiAccess",
  "nothingOn",
  "imap",
] as const;

export type LeftOutReason = (typeof LEFT_OUT_REASONS)[number];

export function emptyCounts(): Counts {
  return Object.fromEntries(COUNT_NAMES.map((name) => [name, 0])) as Counts;
}

export function emptyMailboxCounts(): MailboxCounts {
  return { ...emptyCounts(), notChecked: null };
}
