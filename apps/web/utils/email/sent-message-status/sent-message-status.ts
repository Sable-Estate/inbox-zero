export type SentSign =
  | "notDelivered"
  | "replied"
  | "fileOpened"
  | "opened"
  | "delivered"
  | "noOpenSeen";

export type SentMessageStatusInput = {
  /** The tracking picture's row, when the email has one. */
  open?: {
    firstOpenedAt: string | null;
    lastOpenedAt: string | null;
    openCount: number;
    autoLoadedAt?: string | null;
    fileFirstOpenedAt?: string | null;
    fileLastOpenedAt?: string | null;
    fileOpenCount?: number;
  } | null;
  /** When the failed-delivery notice came, known only inside the conversation. */
  notDeliveredAt?: string | null;
  /** When the first real answer came, known only inside the conversation. */
  repliedAt?: string | null;
};

export type SentMessageStatus = {
  sign: SentSign;
  /** The other signs that are known, strongest first, with their times. */
  others: Array<{ sign: SentSign; at: string | null }>;
};

// Strongest first.
const ORDER: SentSign[] = [
  "notDelivered",
  "replied",
  "fileOpened",
  "opened",
  "delivered",
  "noOpenSeen",
];

/**
 * The one sign to show for a sent email: the strongest that is known. Not
 * delivered and Replied need no picture. Without a picture row and without
 * either of those two there is no sign at all.
 */
export function pickSentMessageStatus(
  input: SentMessageStatusInput,
): SentMessageStatus | null {
  const known = new Map<SentSign, string | null>();
  if (input.notDeliveredAt) known.set("notDelivered", input.notDeliveredAt);
  if (input.repliedAt) known.set("replied", input.repliedAt);
  const open = input.open;
  if (open) {
    if (open.fileFirstOpenedAt) known.set("fileOpened", open.fileFirstOpenedAt);
    if (open.firstOpenedAt) known.set("opened", open.firstOpenedAt);
    if (open.autoLoadedAt) known.set("delivered", open.autoLoadedAt);
    if (!open.firstOpenedAt && !open.autoLoadedAt)
      known.set("noOpenSeen", null);
  }
  const sign = ORDER.find((candidate) => known.has(candidate));
  if (!sign) return null;
  return {
    sign,
    others: ORDER.filter(
      (other) =>
        other !== sign &&
        other !== "delivered" &&
        other !== "noOpenSeen" &&
        known.has(other),
    ).map((other) => ({ sign: other, at: known.get(other) ?? null })),
  };
}
