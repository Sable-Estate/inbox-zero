import type { gmail_v1 } from "@googleapis/gmail";
import {
  type EmailAccountTokens,
  getGmailClientForEmail,
  getOutlookClientForEmail,
} from "@/utils/email-account-client";
import { GmailProvider } from "@/utils/email/google";
import { OutlookProvider } from "@/utils/email/microsoft";
import { createImapProvider } from "@/utils/imap/create-provider";
import type { EmailProvider } from "@/utils/email/types";
import {
  assertProviderNotRateLimited,
  type EmailProviderRateLimitState,
  isProviderRateLimitErrorRecorded,
  recordProviderRateLimitFromError,
} from "@/utils/email/rate-limit";
import { isEmailProviderRateLimitError } from "@/utils/email/is-provider-rate-limit-error";
import { toRateLimitProvider } from "@/utils/email/rate-limit-mode-error";
import { recordEmailAccountProviderIssue } from "@/utils/email/provider-health";
import prisma from "@/utils/prisma";
import type { Logger } from "@/utils/logger";
import { flushLoggerSafely } from "@/utils/logger-flush";

export async function createEmailProvider({
  emailAccountId,
  provider,
  logger,
  tokens,
  gmailClient,
  rateLimitState,
}: {
  emailAccountId: string;
  provider: string;
  logger: Logger;
  tokens?: EmailAccountTokens;
  gmailClient?: gmail_v1.Gmail;
  rateLimitState?: EmailProviderRateLimitState | null;
}): Promise<EmailProvider> {
  if (provider === "imap")
    return createImapProvider({ emailAccountId, logger });

  const rateLimitProvider = toRateLimitProvider(provider);
  if (!rateLimitProvider) throw new Error(`Unsupported provider: ${provider}`);

  try {
    await assertProviderNotRateLimited({
      emailAccountId,
      provider: rateLimitProvider,
      logger,
      source: "create-email-provider",
      prefetchedState: rateLimitState,
    });

    // Quoted reply and forward headers show the date in the account's zone.
    const timeZone = await getAccountTimeZone(emailAccountId);

    if (rateLimitProvider === "google") {
      const client =
        gmailClient ??
        (await getGmailClientForEmail({
          emailAccountId,
          logger,
          tokens,
        }));
      return withProviderFailureLogging(
        new GmailProvider(client, logger, emailAccountId, timeZone),
        { emailAccountId, provider: rateLimitProvider, logger },
      );
    }

    const client = await getOutlookClientForEmail({
      emailAccountId,
      logger,
      tokens,
    });
    return withProviderFailureLogging(
      new OutlookProvider(client, logger, timeZone),
      {
        emailAccountId,
        provider: rateLimitProvider,
        logger,
      },
    );
  } catch (error) {
    logger.warn("Failed to create email provider", {
      error,
      provider: rateLimitProvider,
      source: "create-email-provider",
    });
    await recordProviderIssueSafely({
      emailAccountId,
      provider: rateLimitProvider,
      error,
      logger,
      operation: "createEmailProvider",
    });
    await flushLoggerSafely(logger, {
      action: "createEmailProvider",
      flushReason: "provider-create-error",
      provider: rateLimitProvider,
    }).catch((loggingError) => {
      logger.warn("Failed to flush provider creation failure log", {
        error: loggingError,
        provider: rateLimitProvider,
        source: "create-email-provider",
      });
    });
    throw error;
  }
}

function withProviderFailureLogging(
  emailProvider: EmailProvider,
  {
    emailAccountId,
    provider,
    logger,
  }: {
    emailAccountId: string;
    provider: "google" | "microsoft";
    logger: Logger;
  },
): EmailProvider {
  return new Proxy(emailProvider, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver);
      if (typeof value !== "function") return value;

      return (...args: unknown[]) => {
        let failedAccessToken: string | undefined;
        try {
          failedAccessToken = target.getAccessToken();
        } catch {
          // The operation may still refresh a missing cached access token.
        }
        const recordingContext = {
          emailAccountId,
          provider,
          logger,
          operation: String(property),
        };
        try {
          const result = value.apply(target, args);
          if (!isPromiseLike(result)) return result;

          return result.then(
            (resolved: unknown) =>
              resolved instanceof ReadableStream
                ? recordStreamRateLimits(
                    resolved as ReadableStream<Uint8Array>,
                    recordingContext,
                  )
                : resolved,
            async (error: unknown) => {
              await recordProviderRateLimitSafely(error, recordingContext);
              await logProviderOperationFailureSafely({
                error,
                failedAccessToken,
                ...recordingContext,
              });
              throw error;
            },
          );
        } catch (error) {
          logProviderOperationFailureSafely({
            error,
            failedAccessToken,
            emailAccountId,
            provider,
            operation: String(property),
            logger,
          }).catch(() => undefined);
          throw error;
        }
      };
    },
  }) as EmailProvider;
}

async function logProviderOperationFailureSafely(
  input: ProviderOperationFailureLogInput,
) {
  try {
    await logProviderOperationFailure(input);
  } catch (loggingError) {
    input.logger.warn("Failed to log provider operation failure", {
      error: loggingError,
      emailAccountId: input.emailAccountId,
      provider: input.provider,
      operation: input.operation,
    });
  }
}

async function logProviderOperationFailure({
  error,
  emailAccountId,
  provider,
  logger,
  operation,
  failedAccessToken,
}: {
  error: unknown;
  emailAccountId: string;
  provider: "google" | "microsoft";
  logger: Logger;
  operation: string;
  failedAccessToken?: string;
}) {
  logger.warn("Email provider operation failed", {
    error,
    emailAccountId,
    provider,
    operation,
  });
  await recordProviderIssueSafely({
    emailAccountId,
    provider,
    error,
    logger,
    operation,
    failedAccessToken,
  });
  await flushLoggerSafely(logger, {
    action: "emailProvider",
    flushReason: "provider-operation-error",
    provider,
    operation,
  });
}

async function recordProviderIssueSafely({
  emailAccountId,
  provider,
  error,
  logger,
  operation,
  failedAccessToken,
}: ProviderOperationFailureLogInput) {
  await recordEmailAccountProviderIssue({
    emailAccountId,
    provider,
    error,
    logger,
    operation,
    failedAccessToken,
  }).catch((recordError) => {
    logger.warn("Failed to record provider issue", {
      error: recordError,
      emailAccountId,
      provider,
      operation,
    });
  });
}

type ProviderOperationFailureLogInput = {
  error: unknown;
  emailAccountId: string;
  provider: "google" | "microsoft";
  logger: Logger;
  operation: string;
  failedAccessToken?: string;
};

function isPromiseLike(value: unknown): value is Promise<unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    "then" in value &&
    typeof value.then === "function" &&
    "catch" in value &&
    typeof value.catch === "function"
  );
}

async function getAccountTimeZone(emailAccountId: string) {
  const account = await prisma.emailAccount
    .findUnique({ where: { id: emailAccountId }, select: { timezone: true } })
    .catch(() => null);
  return account?.timezone ?? undefined;
}

type ProviderRateLimitRecordingContext = {
  emailAccountId: string;
  provider: "google" | "microsoft";
  logger: Logger;
  operation: string;
};

async function recordProviderRateLimitSafely(
  error: unknown,
  {
    emailAccountId,
    provider,
    logger,
    operation,
  }: ProviderRateLimitRecordingContext,
) {
  if (!isEmailProviderRateLimitError({ error, provider })) return;
  // withRateLimitTracking inside the provider may have recorded this already.
  if (isProviderRateLimitErrorRecorded(error)) return;
  try {
    await recordProviderRateLimitFromError({
      error,
      emailAccountId,
      provider,
      logger,
      source: `provider-proxy/${operation}`,
    });
  } catch (recordError) {
    logger.warn("Failed to record provider rate-limit state", {
      emailAccountId,
      provider,
      operation,
      error: recordError instanceof Error ? recordError.message : recordError,
    });
  }
}

// A stream resolves before its bytes arrive, so a later read error never
// reaches the promise catch above. Relay every chunk unchanged and record a
// throttled read for the mailbox before passing the error to the consumer.
function recordStreamRateLimits(
  stream: ReadableStream<Uint8Array>,
  context: ProviderRateLimitRecordingContext,
): ReadableStream<Uint8Array> {
  const reader = stream.getReader();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          controller.close();
          return;
        }
        controller.enqueue(value);
      } catch (error) {
        await recordProviderRateLimitSafely(error, context);
        controller.error(error);
      }
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
}
