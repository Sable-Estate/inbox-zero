import prisma from "@/utils/prisma";
import { createScopedLogger } from "@/utils/logger";
import { captureException } from "@/utils/error";
import { createEmailProvider } from "@/utils/email/provider";
import { isImapProvider } from "@/utils/email/provider-types";
import { getEmailProviderRateLimitState } from "@/utils/email/rate-limit";
import { createRunClock, type RunClock } from "@/utils/engine/run-clock";
import { premiumEntitlementSelect } from "@/utils/premium";
import { getErrorName } from "@/utils/mail-work/store";
import { decideWebhookAccount } from "@/utils/webhook/validate-webhook-account";
import { countArrivedMail } from "@/utils/mail-daily-check/arrived";
import {
  COUNT_NAMES,
  emptyCounts,
  emptyMailboxCounts,
  LEFT_OUT_REASONS,
  type LeftOutReason,
  type Counts,
  type MailboxCounts,
} from "@/utils/mail-daily-check/counts";
import {
  createCallGuard,
  ensureTime,
  OutOfTimeError,
  type RunContext,
} from "@/utils/mail-daily-check/context";
import {
  countRuleRunTwice,
  countUnsentLetters,
  findSends,
} from "@/utils/mail-daily-check/database-counts";
import {
  checkSends,
  countUnknownCopies,
  type Mailbox,
} from "@/utils/mail-daily-check/sends";
import {
  getWindow,
  latest,
  MIGRATION_NAME,
  WAIT_FOR_MAILBOXES_MS,
} from "@/utils/mail-daily-check/window";

const logger = createScopedLogger("mail-daily-check");

const MAILBOXES_AT_ONCE = 5;
const TIME_UP = Symbol("time-up");

const accountSelect = {
  id: true,
  email: true,
  userId: true,
  createdAt: true,
  filingEnabled: true,
  filingPrompt: true,
  sentMessageOpenTrackingChoice: true,
  account: {
    select: {
      provider: true,
      access_token: true,
      refresh_token: true,
      disconnectedAt: true,
      updatedAt: true,
    },
  },
  rules: { where: { enabled: true }, select: { createdAt: true } },
  user: {
    select: {
      email: true,
      aiApiKey: true,
      premium: { select: premiumEntitlementSelect },
    },
  },
} as const;

type Job = {
  emailAccountId: string;
  arrived: { from: Date; matchingOnly: boolean } | null;
  sends: string[];
  senders: Mailbox[];
  finished: boolean;
};

type CopyRead = "found" | "reading" | "read" | "failed";

export async function runMailDailyCheck({
  now = new Date(),
  clock = createRunClock(now),
  random = Math.random,
  waitMs = WAIT_FOR_MAILBOXES_MS,
}: {
  now?: Date;
  clock?: RunClock;
  random?: () => number;
  waitMs?: number;
} = {}) {
  const window = getWindow(now);
  let open = true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<typeof TIME_UP>((resolve) => {
    timer = setTimeout(() => resolve(TIME_UP), waitMs);
  });
  try {
    return await runWithin();
  } finally {
    open = false;
    clearTimeout(timer);
  }

  async function runWithin() {
    const read = prisma.emailAccount.findMany({ select: accountSelect });
    // A late answer, or its failure, changes nothing.
    read.catch(() => {});
    const found = await Promise.race([read, deadline]);
    if (found === TIME_UP) throw new OutOfTimeError();
    const accounts = found;
    const byId = new Map(accounts.map((account) => [account.id, account]));

    const results = new Map<string, MailboxCounts>();
    const resultOf = (id: string) => {
      let result = results.get(id);
      if (!result) {
        result = emptyMailboxCounts();
        results.set(id, result);
      }
      return result;
    };
    const fail = (id: string, errorName: string) => {
      const result = resultOf(id);
      result.notChecked ??= errorName;
    };

    const leftOut = Object.fromEntries(
      LEFT_OUT_REASONS.map((reason) => [reason, 0]),
    ) as Record<LeftOutReason, number>;
    const arrivedMailboxes = new Map<
      string,
      { from: Date; matchingOnly: boolean }
    >();
    const migrationRead = findMigrationFinishedAt();
    const migrationAnswer = await Promise.race([migrationRead, deadline]);
    const migrationTimedOut = migrationAnswer === TIME_UP;
    const migrationFinishedAt = migrationTimedOut ? null : migrationAnswer;

    for (const account of accounts) {
      const decision = decideWebhookAccount(account);
      // The daily check doesn't read IMAP mailboxes yet.
      if (decision.ok && isImapProvider(account.account?.provider)) {
        leftOut.imap++;
        continue;
      }
      if (decision.ok) {
        const filingOn = account.filingEnabled && !!account.filingPrompt;
        const oldestRule = account.rules.length
          ? new Date(
              Math.min(...account.rules.map((r) => r.createdAt.getTime())),
            )
          : null;
        arrivedMailboxes.set(account.id, {
          matchingOnly: decision.matchingOnly,
          from: latest(
            window.from,
            account.createdAt,
            migrationFinishedAt,
            filingOn ? null : oldestRule,
          ),
        });
        continue;
      }
      // A mailbox that fails only because of its sign-in is told apart from one
      // that fails for another reason as well.
      const withoutSignInLoss = account.account
        ? decideWebhookAccount({
            ...account,
            account: {
              ...account.account,
              disconnectedAt: null,
              access_token: "set",
              refresh_token: "set",
            },
          })
        : decision;
      const reason = withoutSignInLoss.ok
        ? classifyRefusal(account, decision.reason, window.from)
        : classifyRefusal(account, withoutSignInLoss.reason, window.from);
      if (reason === "signIn") fail(account.id, "Disconnected");
      else leftOut[reason]++;
    }

    if (migrationTimedOut) {
      open = false;
      for (const account of accounts)
        fail(account.id, new OutOfTimeError().name);
      return report({ window, results, leftOut, checked: 0 });
    }

    for (const id of arrivedMailboxes.keys()) resultOf(id);

    const queue: Job[] = [];
    for (const [id, arrived] of arrivedMailboxes) {
      if (!migrationFinishedAt) {
        fail(id, "MigrationNotFinished");
        continue;
      }
      queue.push({
        emailAccountId: id,
        arrived,
        sends: [],
        senders: [],
        finished: false,
      });
    }
    shuffle(queue, random);
    const databaseOrder = accounts.map(({ id }) => id);
    shuffle(databaseOrder, random);
    const databaseDone = new Set<string>();

    let checked = 0;
    const guard = createCallGuard(logger);
    const ctx: RunContext = { clock, isOpen: () => open, logger, ...guard };
    const commit = (apply: () => void) => {
      if (open) apply();
    };
    const copies = new Map<string, { mailbox: Mailbox; state: CopyRead }>();
    const jobs: Job[] = [...queue];
    let databaseFinished = false;
    let wakeUp: (() => void)[] = [];
    const wakeAll = () => {
      const waiting = wakeUp;
      wakeUp = [];
      for (const resolve of waiting) resolve();
    };

    const workOn = async (entry: Job) => {
      const account = byId.get(entry.emailAccountId);
      if (!account) return;
      const id = account.id;
      const providerName = account.account?.provider;
      const log = logger.with({ emailAccountId: id });
      const result = resultOf(id);
      try {
        const rateLimit = await getEmailProviderRateLimitState({
          emailAccountId: id,
          logger: log,
        });
        if (rateLimit && rateLimit.retryAt > clock.now()) {
          commit(() => fail(id, "RateLimited"));
          return;
        }
        ensureTime(ctx);
        const provider = await ctx.call(
          { emailAccountId: id, providerName },
          () =>
            createEmailProvider({
              emailAccountId: id,
              provider: providerName,
              logger: log,
            }),
        );
        const mailbox = { emailAccountId: id, provider };

        if (entry.arrived) {
          const { from, matchingOnly } = entry.arrived;
          const counted = await countArrivedMail({
            ctx,
            provider,
            emailAccountId: id,
            userEmail: account.email,
            matchingOnly,
            from,
            to: window.to,
            now: clock.now(),
          }).catch((error) => {
            commit(() => fail(id, getErrorName(error)));
            if (error instanceof OutOfTimeError) throw error;
            return null;
          });
          if (counted) {
            commit(() => {
              for (const name of Object.keys(
                counted,
              ) as (keyof typeof counted)[]) {
                result[name] += counted[name];
              }
              checked++;
            });
          }
        }

        if (entry.sends.length > 0) {
          const stop: { error?: unknown } = {};
          await checkSends({
            ctx,
            home: mailbox,
            userId: account.userId,
            messageIds: entry.sends,
            window,
            logger: log,
            onSend: ({ notFound, notInImap, error }) =>
              commit(() => {
                if (error) fail(id, getErrorName(error));
                else if (notInImap) result.notInImap++;
                else if (notFound) result.sentNotFound++;
              }),
            onSender: (sender) =>
              commit(() => {
                entry.senders.push(sender);
                if (!copies.has(sender.emailAccountId)) {
                  copies.set(sender.emailAccountId, {
                    mailbox: sender,
                    state: "found",
                  });
                }
              }),
          }).catch((error) => {
            stop.error = error;
            commit(() => fail(id, getErrorName(error)));
          });
          // A sender found by a lookup that then stopped is not read to the end.
          for (const { emailAccountId } of entry.senders) {
            const copy = copies.get(emailAccountId);
            if (stop.error && copy?.state === "found") {
              copy.state = "failed";
              commit(() => fail(emailAccountId, getErrorName(stop.error)));
            }
          }
          if (stop.error instanceof OutOfTimeError) throw stop.error;
          for (const { emailAccountId } of entry.senders) {
            const copy = copies.get(emailAccountId);
            if (copy?.state !== "found") continue;
            copy.state = "reading";
            try {
              const twice = await countUnknownCopies({
                ctx,
                mailbox: copy.mailbox,
                userId: account.userId,
                window,
              });
              commit(() => {
                resultOf(emailAccountId).sentTwice += twice;
              });
              copy.state = "read";
            } catch (error) {
              copy.state = "failed";
              commit(() => fail(emailAccountId, getErrorName(error)));
              if (error instanceof OutOfTimeError) throw error;
            }
          }
        }
      } catch (error) {
        commit(() => fail(id, getErrorName(error)));
      } finally {
        entry.finished = true;
      }
    };

    const countDatabase = async (id: string) => {
      const add = (counts: Partial<Counts>) =>
        commit(() => {
          const result = resultOf(id);
          for (const name of Object.keys(counts) as (keyof Counts)[]) {
            result[name] += counts[name] ?? 0;
          }
        });
      try {
        const { counts, messageIds } = await findSends({
          emailAccountId: id,
          window,
        });
        add(counts);
        const imap = isImapProvider(byId.get(id)?.account?.provider);
        if (open && messageIds.length > 0 && !imap) {
          const job = {
            emailAccountId: id,
            arrived: null,
            sends: messageIds,
            senders: [],
            finished: false,
          };
          jobs.push(job);
          queue.push(job);
          wakeAll();
        }
      } catch (error) {
        commit(() => fail(id, getErrorName(error)));
      }
      try {
        add(await countRuleRunTwice({ emailAccountId: id, window }));
      } catch (error) {
        commit(() => fail(id, getErrorName(error)));
      }
      try {
        add(await countUnsentLetters({ emailAccountId: id, window, now }));
      } catch (error) {
        commit(() => fail(id, getErrorName(error)));
      }
      databaseDone.add(id);
    };

    let nextMailbox = 0;
    const databaseWorker = async () => {
      while (nextMailbox < databaseOrder.length && !clock.expired() && open) {
        await countDatabase(databaseOrder[nextMailbox++]);
      }
    };
    const providerWorker = async () => {
      while (open && !clock.expired()) {
        const job = queue.shift();
        if (job) {
          await workOn(job);
          continue;
        }
        if (databaseFinished) return;
        await new Promise<void>((resolve) => wakeUp.push(resolve));
      }
    };

    const databaseRun = Promise.all(
      Array.from({ length: MAILBOXES_AT_ONCE }, databaseWorker),
    ).then(() => {
      databaseFinished = true;
      wakeAll();
    });
    await Promise.race([
      Promise.all([
        databaseRun,
        ...Array.from({ length: MAILBOXES_AT_ONCE }, providerWorker),
      ]),
      deadline,
    ]);
    open = false;
    const outOfTime = new OutOfTimeError().name;
    for (const job of jobs) {
      if (!job.finished) fail(job.emailAccountId, outOfTime);
    }
    for (const [emailAccountId, copy] of copies) {
      if (copy.state === "found" || copy.state === "reading") {
        fail(emailAccountId, outOfTime);
      }
    }
    for (const id of databaseOrder) {
      if (!databaseDone.has(id)) fail(id, outOfTime);
    }

    return report({ window, results, leftOut, checked });
  }
}

function report({
  window,
  results,
  leftOut,
  checked,
}: {
  window: { from: Date; to: Date };
  results: Map<string, MailboxCounts>;
  leftOut: Record<LeftOutReason, number>;
  checked: number;
}) {
  const counts = emptyCounts();
  const notCheckedErrors: Record<string, number> = {};
  let notChecked = 0;
  for (const result of results.values()) {
    for (const name of COUNT_NAMES) counts[name] += result[name];
    if (result.notChecked) {
      notChecked++;
      notCheckedErrors[result.notChecked] =
        (notCheckedErrors[result.notChecked] ?? 0) + 1;
    }
  }
  const total = { ...counts, notChecked, notCheckedErrors, checked, leftOut };
  const summary = {
    from: window.from.toISOString(),
    to: window.to.toISOString(),
    ...total,
  };

  logger.info("Daily mail check", summary);
  const alarming = [
    "missed",
    "sentTwice",
    "sentNotFound",
    "overdue",
    "uncertain",
    "failed",
    "notChecked",
  ] as const;
  if (alarming.some((name) => total[name] > 0)) {
    captureException(new Error("Daily mail check found a problem"), {
      extra: summary,
    });
  }

  return {
    from: summary.from,
    to: summary.to,
    total,
    mailboxes: Object.fromEntries(results),
  };
}

async function findMigrationFinishedAt() {
  try {
    const rows = await prisma.$queryRaw<{ finished_at: Date }[]>`
      SELECT finished_at FROM _prisma_migrations
      WHERE migration_name = ${MIGRATION_NAME} AND finished_at IS NOT NULL
      LIMIT 1`;
    return rows[0]?.finished_at ?? null;
  } catch (error) {
    logger.error("Could not read the migration table", {
      errorName: getErrorName(error),
    });
    return null;
  }
}

function classifyRefusal(
  account: {
    account: {
      disconnectedAt: Date | null;
      updatedAt: Date;
    } | null;
  },
  reason: ReturnType<typeof decideWebhookAccount> extends infer D
    ? D extends { ok: false; reason: infer R }
      ? R
      : never
    : never,
  windowStart: Date,
): LeftOutReason | "signIn" {
  switch (reason) {
    case "no-plan":
      return "noPlan";
    case "no-ai-access":
      return "noAiAccess";
    case "nothing-on":
      return "nothingOn";
    case "disconnected":
    case "no-tokens": {
      const disconnectedAt = account.account?.disconnectedAt;
      const recent = disconnectedAt
        ? disconnectedAt > windowStart
        : !!account.account && account.account.updatedAt > windowStart;
      return recent ? "signIn" : "disconnectedEarlier";
    }
  }
}

function shuffle<T>(items: T[], random: () => number) {
  for (let i = items.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [items[i], items[j]] = [items[j], items[i]];
  }
}
