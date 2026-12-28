import prisma from "@/utils/prisma";
import {
  EmailSendOperationStatus,
  ExecutedActionStatus,
  ScheduledActionStatus,
  ScheduledEmailStatus,
} from "@/generated/prisma/enums";
import { SENDING_ACTION_TYPES } from "@/utils/ai/sending-action";
import type { Counts } from "@/utils/mail-daily-check/counts";
import { chunk } from "@/utils/mail-daily-check/context";
import { LOOKUP_CHUNK } from "@/utils/mail-daily-check/arrived";
import {
  isInWindow,
  OVERDUE_AFTER_MS,
  type CheckWindow,
} from "@/utils/mail-daily-check/window";

type Letter = {
  key: string;
  kind: "uncertain" | "failed" | "overdue";
};

type CountPart = Partial<Counts>;

const KIND_ORDER = ["uncertain", "failed", "overdue"] as const;

/**
 * The parts of one mailbox that need only the database: its sends of the
 * window (`sent`, `withoutId`), the rule that ran twice (`sentTwice`) and the
 * mail that didn't leave or may not have (`overdue`, `uncertain`, `failed`).
 * The parts are independent and each reads one query after the other, so a
 * mailbox holds one connection.
 */
export async function findSends({
  emailAccountId,
  window,
}: {
  emailAccountId: string;
  window: CheckWindow;
}): Promise<{ counts: CountPart; messageIds: string[] }> {
  const operations = await prisma.emailSendOperation.findMany({
    where: {
      emailAccountId,
      status: EmailSendOperationStatus.SENT,
      processingStartedAt: { gte: window.from, lte: window.to },
    },
    select: { result: true },
  });
  const actions = await prisma.executedAction.findMany({
    where: {
      executedRule: { emailAccountId },
      sentMessageIds: { isEmpty: false },
      OR: [
        { executedAt: { gte: window.from, lte: window.to } },
        { executedAt: null, createdAt: { gte: window.from, lte: window.to } },
      ],
    },
    select: { sentMessageIds: true },
  });

  const ids = new Set<string>();
  let withoutId = 0;
  for (const { result } of operations) {
    const messageId = readSentMessageId(result);
    // Not an error: the provider gave no id.
    if (messageId) ids.add(messageId);
    else withoutId++;
  }
  for (const { sentMessageIds } of actions) {
    for (const messageId of sentMessageIds) ids.add(messageId);
  }
  return {
    counts: { sent: ids.size, withoutId },
    messageIds: [...ids],
  };
}

function readSentMessageId(result: unknown) {
  if (!result || typeof result !== "object") return null;
  const { messageId } = result as { messageId?: unknown };
  return typeof messageId === "string" && messageId ? messageId : null;
}

/**
 * The same rule, message, type and recipients sent twice. One message may
 * match several rules that each send, so the rule is part of the key.
 */
export async function countRuleRunTwice({
  emailAccountId,
  window,
}: {
  emailAccountId: string;
  window: CheckWindow;
}): Promise<CountPart> {
  const select = {
    id: true,
    type: true,
    to: true,
    cc: true,
    bcc: true,
    executedAt: true,
    createdAt: true,
    executedRuleId: true,
    executedRule: { select: { messageId: true, ruleId: true } },
  } as const;

  const inWindow = await prisma.executedAction.findMany({
    where: {
      executedRule: { emailAccountId },
      sentMessageIds: { isEmpty: false },
      OR: [
        { executedAt: { gte: window.from, lte: window.to } },
        { executedAt: null, createdAt: { gte: window.from, lte: window.to } },
      ],
    },
    select,
  });
  if (inWindow.length === 0) return {};

  const messageIds = [
    ...new Set(inWindow.map(({ executedRule }) => executedRule.messageId)),
  ];
  type Action = (typeof inWindow)[number];
  const groups = new Map<string, Action[]>();
  for (const part of chunk(messageIds, LOOKUP_CHUNK)) {
    const peers = await prisma.executedAction.findMany({
      where: {
        sentMessageIds: { isEmpty: false },
        executedRule: { emailAccountId, messageId: { in: part } },
      },
      select,
    });
    for (const peer of peers) {
      const key = JSON.stringify([
        peer.executedRule.messageId,
        peer.executedRule.ruleId,
        peer.type,
        peer.to,
        peer.cc,
        peer.bcc,
      ]);
      const group = groups.get(key);
      if (group) group.push(peer);
      else groups.set(key, [peer]);
    }
  }

  const when = (action: Action) =>
    (action.executedAt ?? action.createdAt).getTime();
  const earlier = (a: Action, b: Action) =>
    when(a) < when(b) || (when(a) === when(b) && a.id < b.id);

  // The text is read only for keys that occur more than once.
  const repeated = [...groups.values()].filter((group) => group.length > 1);
  const texts = new Map<string, string>();
  for (const part of chunk(
    repeated.flatMap((group) => group.map(({ id }) => id)),
    LOOKUP_CHUNK,
  )) {
    const rows = await prisma.executedAction.findMany({
      where: { id: { in: part } },
      select: { id: true, subject: true, content: true },
    });
    for (const row of rows) {
      texts.set(row.id, JSON.stringify([row.subject, row.content]));
    }
  }

  const inWindowIds = new Set(inWindow.map(({ id }) => id));
  let sentTwice = 0;
  for (const group of repeated) {
    for (const action of group) {
      if (!inWindowIds.has(action.id)) continue;
      const isDouble = group.some((peer) => {
        if (peer.id === action.id || !earlier(peer, action)) return false;
        if (
          peer.executedRuleId !== action.executedRuleId &&
          action.executedRule.ruleId
        ) {
          return true;
        }
        return texts.get(peer.id) === texts.get(action.id);
      });
      if (isDouble) sentTwice++;
    }
  }
  return { sentTwice };
}

export async function countUnsentLetters({
  emailAccountId,
  window,
  now,
}: {
  emailAccountId: string;
  window: CheckWindow;
  now: Date;
}): Promise<CountPart> {
  const overdueBefore = new Date(now.getTime() - OVERDUE_AFTER_MS);
  const range = { gte: window.from, lte: window.to };
  const sending = { in: [...SENDING_ACTION_TYPES] };
  const recipients = ({
    to,
    cc,
    bcc,
  }: {
    to: string | null;
    cc: string | null;
    bcc: string | null;
  }) => `${to}|${cc}|${bcc}`;

  const operations = await prisma.emailSendOperation.findMany({
    where: {
      emailAccountId,
      status: {
        in: [
          EmailSendOperationStatus.PROCESSING,
          EmailSendOperationStatus.UNCERTAIN,
        ],
      },
      processingStartedAt: range,
    },
    select: { clientMutationId: true, status: true },
  });
  const scheduledEmails = await prisma.scheduledEmail.findMany({
    where: {
      emailAccountId,
      OR: [
        {
          status: {
            in: [ScheduledEmailStatus.PENDING, ScheduledEmailStatus.PROCESSING],
          },
          OR: [
            { executionQueuedAt: { lt: overdueBefore } },
            { executionQueuedAt: null, sendAt: { lt: overdueBefore } },
          ],
        },
        {
          status: {
            in: [
              ScheduledEmailStatus.UNCERTAIN,
              ScheduledEmailStatus.FAILED,
              ScheduledEmailStatus.BLOCKED_AUTH,
            ],
          },
          sendAt: range,
        },
      ],
    },
    select: {
      clientMutationId: true,
      status: true,
      sendAt: true,
      executionQueuedAt: true,
    },
  });
  const scheduledActions = await prisma.scheduledAction.findMany({
    where: {
      emailAccountId,
      actionType: sending,
      OR: [
        {
          status: ScheduledActionStatus.PENDING,
          scheduledFor: { lt: overdueBefore },
        },
        { status: ScheduledActionStatus.EXECUTING, updatedAt: range },
        { status: ScheduledActionStatus.FAILED, scheduledFor: range },
      ],
    },
    select: {
      executedRuleId: true,
      actionType: true,
      to: true,
      cc: true,
      bcc: true,
      status: true,
    },
  });
  const executedActions = await prisma.executedAction.findMany({
    where: {
      executedRule: { emailAccountId },
      type: sending,
      OR: [
        { executionStatus: null, executionStartedAt: range },
        { executionStatus: ExecutedActionStatus.FAILED, executedAt: range },
      ],
    },
    select: {
      executedRuleId: true,
      type: true,
      to: true,
      cc: true,
      bcc: true,
      executionStatus: true,
    },
  });

  const letters: Letter[] = [];
  for (const row of operations) {
    letters.push({
      key: `mail:${row.clientMutationId}`,
      kind:
        row.status === EmailSendOperationStatus.UNCERTAIN
          ? "uncertain"
          : "overdue",
    });
  }
  for (const row of scheduledEmails) {
    const key = `mail:${row.clientMutationId}`;
    const open =
      row.status === ScheduledEmailStatus.PENDING ||
      row.status === ScheduledEmailStatus.PROCESSING;
    if (open) {
      // The time of the first try: each new try resets the others.
      const since = row.executionQueuedAt ?? row.sendAt;
      if (since < overdueBefore) letters.push({ key, kind: "overdue" });
    } else if (isInWindow(row.sendAt, window)) {
      letters.push({
        key,
        kind:
          row.status === ScheduledEmailStatus.UNCERTAIN
            ? "uncertain"
            : "failed",
      });
    }
  }
  for (const row of scheduledActions) {
    letters.push({
      key: `action:${row.executedRuleId}:${row.actionType}:${recipients(row)}`,
      kind: row.status === ScheduledActionStatus.FAILED ? "failed" : "overdue",
    });
  }
  for (const row of executedActions) {
    letters.push({
      key: `action:${row.executedRuleId}:${row.type}:${recipients(row)}`,
      kind: row.executionStatus ? "failed" : "uncertain",
    });
  }

  // One letter counts once, in the first that fits.
  const first = new Map<string, Letter>();
  for (const letter of letters) {
    const known = first.get(letter.key);
    if (
      !known ||
      KIND_ORDER.indexOf(letter.kind) < KIND_ORDER.indexOf(known.kind)
    ) {
      first.set(letter.key, letter);
    }
  }
  const counts: CountPart = { uncertain: 0, failed: 0, overdue: 0 };
  for (const { kind } of first.values()) counts[kind]!++;
  return counts;
}
