import {
  canonicalizeEmailAddress,
  extractNameFromEmail,
  splitRecipientList,
} from "@/utils/email";
import { GmailLabel } from "@/utils/gmail/label";
import type { ParticipantMessage } from "@/app/(app)/[emailAccountId]/mail/thread-participants";

export type ThreadParticipantRole = "wrote" | "to" | "cc";

export type ThreadParticipant = {
  /** Empty when the header holds no complete address, e.g. a hidden list. */
  address: string;
  names: string[];
  role: ThreadParticipantRole;
  isMe: boolean;
};

const ROLE_RANK: Record<ThreadParticipantRole, number> = {
  wrote: 0,
  to: 1,
  cc: 2,
};

/** Everyone in From, To and Cc of the non-draft messages, once each. */
export function getThreadParticipantRoles(
  messages: ParticipantMessage[],
  userEmail: string,
  /** Shown in place of the account owner's own name. */
  meLabel: string,
): ThreadParticipant[] {
  const normalizedUserEmail = canonicalizeEmailAddress(userEmail);
  const participants = new Map<string, ThreadParticipant>();

  const add = (header: string, role: ThreadParticipantRole) => {
    const address = canonicalizeEmailAddress(header);
    const key = address || header.trim().toLowerCase();
    if (!key) return;

    const isMe = Boolean(address) && address === normalizedUserEmail;
    const name = isMe ? meLabel : extractNameFromEmail(header) || address;
    const existing = participants.get(key);
    if (!existing) {
      participants.set(key, {
        address,
        names: name ? [name] : [],
        role,
        isMe,
      });
      return;
    }
    if (name && !existing.names.includes(name)) existing.names.push(name);
    if (ROLE_RANK[role] < ROLE_RANK[existing.role]) existing.role = role;
  };

  for (const message of messages) {
    if (message.labelIds?.includes(GmailLabel.DRAFT)) continue;
    add(message.headers.from, "wrote");
    for (const recipient of splitRecipientList(message.headers.to)) {
      add(recipient, "to");
    }
    for (const recipient of splitRecipientList(message.headers.cc ?? "")) {
      add(recipient, "cc");
    }
  }

  return [...participants.values()].sort(
    (a, b) => ROLE_RANK[a.role] - ROLE_RANK[b.role],
  );
}
