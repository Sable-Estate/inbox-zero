import prisma from "@/utils/prisma";
import {
  EmailSendOperationStatus,
  ExecutedActionStatus,
  ScheduledActionStatus,
  ScheduledEmailStatus,
} from "@/generated/prisma/enums";
import { SENDING_ACTION_TYPES } from "@/utils/ai/sending-action";
import { emptyCounts, type Counts } from "@/utils/mail-daily-check/counts";
import {
  isInWindow,
  OVERDUE_AFTER_MS,
  type CheckWindow,
} from "@/utils/mail-daily-check/window";

export type SendItem = { emailAccountId: string; messageId: string };

type Letter = {
  emailAccountId: string;
  key: string;
  kind: "uncertain" | "failed" | "overdue";
};

const KIND_ORDER = ["uncertain", "failed", "overdue"] as const;

/**
 * Everything that needs only the database: the sends of the window (`sent`,
 * `withoutId`), the rule that ran twice (`sentTwice`) and the mail that didn't
 * leave or may not have (`overdue`, `uncertain`, `failed`).
 */
export async function countFromDatabase({
  window,
  now,
}: {
  window: CheckWindow;
  now: Date;
}) {
  const perMailbox = new Map<string, Counts>();
  const countsOf = (emailAccountId: string) => {
    let counts = perMailbox.get(emailAccountId);
    if (!counts) {
      counts = emptyCounts();
      perMailbox.set(emailAccountId, counts);
    }
    return counts;
  };

  const sendItems = await findSends(window, countsOf);
  await countRuleRunTwice(window, countsOf);
  await countUnsentLetters(window, now, countsOf);
  return { perMailbox, sendItems };
}

async function findSends(
  window: CheckWindow,
  countsOf: (emailAccountId: string) => Counts,
) {
  const [operations, actions] = await Promise.all([
    prisma.emailSendOperation.findMany({
      where: {
        status: EmailSendOperationStatus.SENT,
        processingStartedAt: { gte: window.from, lte: window.to },
      },
      select: { emailAccountId: true, result: true },
    }),
    prisma.executedAction.findMany({
      where: {
        sentMessageIds: { isEmpty: false },
        OR: [
          { executedAt: { gte: window.from, lte: window.to } },
          {
            executedAt: null,
            createdAt: { gte: window.from, lte: window.to },
          },
        ],
      },
      select: {
        sentMessageIds: true,
        executedRule: { select: { emailAccountId: true } },
      },
    }),
  ]);

  const items = new Map<string, SendItem>();
  const add = (emailAccountId: string, messageId: string) =>
    items.set(`${emailAccountId}:${messageId}`, { emailAccountId, messageId });

  for (const { emailAccountId, result } of operations) {
    const messageId = readSentMessageId(result);
    // Not an error: the provider gave no id.
    if (messageId) add(emailAccountId, messageId);
    else countsOf(emailAccountId).withoutId++;
  }
  for (const { sentMessageIds, executedRule } of actions) {
    for (const messageId of sentMessageIds) {
      add(executedRule.emailAccountId, messageId);
    }
  }
  for (const { emailAccountId } of items.values()) {
    countsOf(emailAccountId).sent++;
  }
  return [...items.values()];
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
async function countRuleRunTwice(
  window: CheckWindow,
  countsOf: (emailAccountId: string) => Counts,
) {
  const select = {
    id: true,
    type: true,
    to: true,
    cc: true,
    bcc: true,
    subject: true,
    content: true,
    executedAt: true,
    createdAt: true,
    executedRuleId: true,
    executedRule: {
      select: { emailAccountId: true, messageId: true, ruleId: true },
    },
  } as const;

  const inWindow = await prisma.executedAction.findMany({
    where: {
      sentMessageIds: { isEmpty: false },
      OR: [
        { executedAt: { gte: window.from, lte: window.to } },
        { executedAt: null, createdAt: { gte: window.from, lte: window.to } },
      ],
    },
    select,
  });
  if (inWindow.length === 0) return;

  const peers = await prisma.executedAction.findMany({
    where: {
      sentMessageIds: { isEmpty: false },
      executedRule: {
        OR: [
          ...new Set(
            inWindow.map(
              ({ executedRule }) =>
                `${executedRule.emailAccountId}\u0000${executedRule.messageId}`,
            ),
          ),
        ].map((pair) => {
          const [emailAccountId, messageId] = pair.split("\u0000");
          return { emailAccountId, messageId };
        }),
      },
    },
    select,
  });

  type Action = (typeof peers)[number];
  const when = (action: Action) =>
    (action.executedAt ?? action.createdAt).getTime();
  const earlier = (a: Action, b: Action) =>
    when(a) < when(b) || (when(a) === when(b) && a.id < b.id);
  const sameKey = (a: Action, b: Action) =>
    a.executedRule.emailAccountId === b.executedRule.emailAccountId &&
    a.executedRule.messageId === b.executedRule.messageId &&
    a.executedRule.ruleId === b.executedRule.ruleId &&
    a.type === b.type &&
    a.to === b.to &&
    a.cc === b.cc &&
    a.bcc === b.bcc;

  for (const action of inWindow) {
    const isDouble = peers.some((peer) => {
      if (peer.id === action.id || !sameKey(peer, action)) return false;
      if (!earlier(peer, action)) return false;
      if (
        peer.executedRuleId !== action.executedRuleId &&
        action.executedRule.ruleId
      ) {
        return true;
      }
      return peer.subject === action.subject && peer.content === action.content;
    });
    if (isDouble) countsOf(action.executedRule.emailAccountId).sentTwice++;
  }
}

async function countUnsentLetters(
  window: CheckWindow,
  now: Date,
  countsOf: (emailAccountId: string) => Counts,
) {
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

  const [operations, scheduledEmails, scheduledActions, executedActions] =
    await Promise.all([
      prisma.emailSendOperation.findMany({
        where: {
          status: {
            in: [
              EmailSendOperationStatus.PROCESSING,
              EmailSendOperationStatus.UNCERTAIN,
            ],
          },
          processingStartedAt: range,
        },
        select: {
          emailAccountId: true,
          clientMutationId: true,
          status: true,
        },
      }),
      prisma.scheduledEmail.findMany({
        where: {
          OR: [
            {
              status: {
                in: [
                  ScheduledEmailStatus.PENDING,
                  ScheduledEmailStatus.PROCESSING,
                ],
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
          emailAccountId: true,
          clientMutationId: true,
          status: true,
          sendAt: true,
          executionQueuedAt: true,
        },
      }),
      prisma.scheduledAction.findMany({
        where: {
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
          emailAccountId: true,
          executedRuleId: true,
          actionType: true,
          to: true,
          cc: true,
          bcc: true,
          status: true,
        },
      }),
      prisma.executedAction.findMany({
        where: {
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
          executedRule: { select: { emailAccountId: true } },
        },
      }),
    ]);

  const letters: Letter[] = [];
  for (const row of operations) {
    letters.push({
      emailAccountId: row.emailAccountId,
      key: `mail:${row.emailAccountId}:${row.clientMutationId}`,
      kind:
        row.status === EmailSendOperationStatus.UNCERTAIN
          ? "uncertain"
          : "overdue",
    });
  }
  for (const row of scheduledEmails) {
    const key = `mail:${row.emailAccountId}:${row.clientMutationId}`;
    const open =
      row.status === ScheduledEmailStatus.PENDING ||
      row.status === ScheduledEmailStatus.PROCESSING;
    if (open) {
      // The time of the first try: each new try resets the others.
      const since = row.executionQueuedAt ?? row.sendAt;
      if (since < overdueBefore) {
        letters.push({
          emailAccountId: row.emailAccountId,
          key,
          kind: "overdue",
        });
      }
    } else if (isInWindow(row.sendAt, window)) {
      letters.push({
        emailAccountId: row.emailAccountId,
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
      emailAccountId: row.emailAccountId,
      key: `action:${row.executedRuleId}:${row.actionType}:${recipients(row)}`,
      kind: row.status === ScheduledActionStatus.FAILED ? "failed" : "overdue",
    });
  }
  for (const row of executedActions) {
    letters.push({
      emailAccountId: row.executedRule.emailAccountId,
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
  for (const { emailAccountId, kind } of first.values()) {
    countsOf(emailAccountId)[kind]++;
  }
}
