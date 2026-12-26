import { extractEmailAddresses } from "@/utils/email";
import { GmailLabel } from "@/utils/gmail/label";
import type { ParsedMessage } from "@/utils/types";

export type SentThreadFacts = {
  repliedAt?: string;
  notDeliveredAt?: string;
  /**
   * Set when the email has several recipients and the notices do not cover all
   * of them. The address is there only when exactly one of the email's own
   * recipients is named.
   */
  notDeliveredToSome?: { address?: string };
};

/**
 * What the conversation on screen says about each email the user sent: a real
 * answer, or a failed-delivery notice. A message whose facts are not known
 * (older stored mail, older desktop app) never counts for either.
 */
export function sentThreadFacts({
  messages,
  userEmail,
  ownAddresses = [],
}: {
  messages: ParsedMessage[];
  userEmail: string;
  /** Other addresses of the person that the account knows, such as send-as aliases. */
  ownAddresses?: string[];
}): Map<string, SentThreadFacts> {
  const own = new Set([userEmail, ...ownAddresses].map(normalizeAddress));
  const fromUser = (message: ParsedMessage) =>
    message.labelIds?.includes(GmailLabel.SENT) ||
    own.has(senderAddress(message));
  const candidates = messages
    .filter((message) => !message.labelIds?.includes(GmailLabel.DRAFT))
    .map((message) => ({ message, at: messageTime(message) }))
    .filter(
      (item): item is { message: ParsedMessage; at: number } =>
        item.at !== null,
    )
    .sort((a, b) => a.at - b.at);
  // Mail sent to oneself comes back as a second copy with the same Message-ID.
  const keptCopy = new Map<string, ParsedMessage>();
  for (const { message } of candidates) {
    const id = normalizeMessageId(message.headers["message-id"]);
    if (!id || !fromUser(message)) continue;
    const kept = keptCopy.get(id);
    if (
      !kept ||
      (!kept.labelIds?.includes(GmailLabel.SENT) &&
        message.labelIds?.includes(GmailLabel.SENT))
    )
      keptCopy.set(id, message);
  }
  const ordered = candidates.filter(({ message }) => {
    const id = normalizeMessageId(message.headers["message-id"]);
    const kept = id ? keptCopy.get(id) : undefined;
    return !kept || kept === message;
  });

  const sent = ordered
    .filter(({ message }) => fromUser(message))
    .map(({ message, at }) => ({
      message,
      at,
      id: normalizeMessageId(message.headers["message-id"]),
      recipients: new Set(
        [message.headers.to, message.headers.cc, message.headers.bcc]
          .flatMap((header) => (header ? extractEmailAddresses(header) : []))
          .map(normalizeAddress),
      ),
    }));
  const facts = new Map<string, SentThreadFacts>();
  if (sent.length === 0) return facts;
  const othersInConversation = new Set(
    ordered
      .filter(({ message }) => !fromUser(message))
      .flatMap(({ message }) => {
        const id = normalizeMessageId(message.headers["message-id"]);
        return id ? [id] : [];
      }),
  );
  const byMessageId = new Map(
    sent.flatMap((item) => (item.id ? [[item.id, item] as const] : [])),
  );
  const namedInNotices = new Map<string, Set<string>>();
  const remember = (
    target: (typeof sent)[number],
    key: keyof SentThreadFacts,
    at: number,
  ) => {
    const current = facts.get(target.message.id) ?? {};
    if (!current[key]) {
      facts.set(target.message.id, {
        ...current,
        [key]: new Date(at).toISOString(),
      });
    }
  };

  for (const { message, at } of ordered) {
    if (fromUser(message)) continue;
    const named = normalizeMessageId(message.headers["in-reply-to"]);

    if (message.deliveryFailed === true) {
      const earlier = sent.filter((item) => item.at <= at);
      const target = named
        ? byMessageId.get(named)
        : earlier.length === 1
          ? earlier[0]
          : undefined;
      if (target && target.at <= at) {
        remember(target, "notDeliveredAt", at);
        const text = noticeText(message);
        const failed = namedInNotices.get(target.message.id) ?? new Set();
        for (const address of target.recipients) {
          if (text.includes(address)) failed.add(address);
        }
        namedInNotices.set(target.message.id, failed);
      }
      continue;
    }

    if (message.automatic !== false) continue;
    const sender = senderAddress(message);
    const earlier = sent.filter((item) => item.at < at);
    // A reply that names someone else's message answers that message.
    const answersSomeoneElse = named ? othersInConversation.has(named) : false;
    const target = answersSomeoneElse
      ? undefined
      : ((named ? byMessageId.get(named) : undefined) ??
        [...earlier].reverse().find((item) => item.recipients.has(sender)));
    if (target && target.at < at && target.recipients.has(sender)) {
      remember(target, "repliedAt", at);
    }
  }
  for (const item of sent) {
    const current = facts.get(item.message.id);
    const failed = namedInNotices.get(item.message.id);
    if (!current?.notDeliveredAt || !failed) continue;
    if (item.recipients.size <= 1 || failed.size >= item.recipients.size)
      continue;
    current.notDeliveredToSome =
      failed.size === 1 ? { address: [...failed][0] } : {};
  }
  return facts;
}

function noticeText(message: ParsedMessage) {
  return [
    message.headers["x-failed-recipients" as keyof typeof message.headers],
    message.snippet,
    message.textPlain,
    message.textHtml,
  ]
    .join(" ")
    .toLowerCase();
}

function messageTime(message: ParsedMessage) {
  const internal = message.internalDate
    ? Number(message.internalDate)
    : Number.NaN;
  if (Number.isFinite(internal)) return internal;
  const parsed = Date.parse(message.headers.date || message.date);
  return Number.isNaN(parsed) ? null : parsed;
}

function senderAddress(message: ParsedMessage) {
  return normalizeAddress(extractEmailAddresses(message.headers.from)[0] ?? "");
}

function normalizeAddress(address: string) {
  return address.trim().toLowerCase();
}

function normalizeMessageId(value: string | undefined) {
  const first = value?.trim().split(/\s+/)[0];
  return first ? first.replace(/^<|>$/g, "").toLowerCase() : null;
}
